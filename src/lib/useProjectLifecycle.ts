import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_SETTINGS, presetById, type CaptionSettings } from "../captions/style";
import type { DecodeOptions, DecodingMethod, LangChoice, Word } from "../engine";
import { DEFAULT_LANG } from "../engine/languages";
import { DEFAULT_MODEL, type ModelId } from "../models";
import type { Crop } from "./crop";
import { DEFAULT_JUMP_CUT, readJumpCut, type JumpCut } from "./cuts";
import { duration as fmtDuration } from "./format";
import { PROJECT_EXT, sameMedia, type Project } from "./projectStore";
import { readStorage, writeStorage } from "./storage";
import { defaultTemplate, withLook, type Frame, type Template } from "./templates";
import type { Faces } from "../faces";
import type { Term } from "./vocabulary";
import { T } from "../i18n";
import { isSubtitle, parseSubtitles, readSubtitle, SUBTITLE_EXTS } from "./subtitles";
import type { Job, TimeRange } from "./useTranscriber";

export const EMPTY_BANDS = new Float32Array(0);
export const NO_CUTS: TimeRange[] = [];
export const ACCEPT = `audio/*,video/*,.mkv,.mov,.m4a,.flac,.ogg,.opus,${SUBTITLE_EXTS},${PROJECT_EXT}`;
/** Seconds of transcription work after which cancelling asks first. */
const LONG_JOB_SEC = 60;

type PickerWindow = Window & {
  showOpenFilePicker?: (o: object) => Promise<FileSystemFileHandle[]>;
};
type HandleItem = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
};

const PICKER_TYPES = [
  {
    description: T.app.pickerTypes,
    accept: {
      "video/*": [".mp4", ".mov", ".mkv", ".webm", ".m4v"],
      "audio/*": [".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus", ".aac"],
      "application/x-subrip": [".srt"],
      "text/vtt": [".vtt"],
      "application/json": [PROJECT_EXT],
    },
  },
];

export const optionsFor = (
  method: DecodingMethod,
  lang: LangChoice = "tr",
  music = false,
  vocals = false,
): DecodeOptions => ({
  method,
  lang,
  music,
  vocals: music && vocals,
  maxActivePaths: 4,
  lmScale: 0.6,
  lodrScale: -0.5,
});

export const forNewProject = (s: CaptionSettings): CaptionSettings => {
  const preset = presetById(s.preset).id;
  return s.voiceEmphasis ||
    s.hidden ||
    s.kinetic?.on ||
    (s.picture ?? "video") !== "video" ||
    s.preset !== preset
    ? {
        ...s,
        preset,
        voiceEmphasis: false,
        hidden: false,
        picture: "video",
        ...(s.kinetic && { kinetic: { ...s.kinetic, on: false } }),
      }
    : s;
};

/** The look a new project starts with: the one the user last chose (opening a project does not change it). */
export function loadSettings(): CaptionSettings {
  try {
    return forNewProject({
      ...DEFAULT_SETTINGS,
      ...JSON.parse(readStorage("harfiyen.captions") ?? "{}"),
    });
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Remembered only when the user changes something, so a reopened project's look stays with that project. */
export function saveSettings(s: CaptionSettings) {
  writeStorage("harfiyen.captions", JSON.stringify(s));
}

/** The jump cut a new project starts with: off, with the lengths last used. */
export function offJumpCut(): JumpCut {
  try {
    return {
      ...(readJumpCut(JSON.parse(readStorage("harfiyen.jumpCut") ?? "null")) ?? DEFAULT_JUMP_CUT),
      on: false,
    };
  } catch {
    return DEFAULT_JUMP_CUT;
  }
}

/** The lengths the user picked, for the next project; a reopened project's do not count. */
export function saveJumpCut({ gap, pad, fillers }: JumpCut) {
  writeStorage("harfiyen.jumpCut", JSON.stringify({ gap, pad, fillers }));
}

/** The look a new project starts with: the default template's when there is one, else the one last chosen. */
export function newProjectSettings(): CaptionSettings {
  const base = loadSettings();
  const look = defaultTemplate()?.look;
  return look ? withLook(base, look) : base;
}

/** The jump cut a new project starts with: the default template's when it has one, else off. */
export const newProjectJumpCut = (): JumpCut => defaultTemplate()?.jumpCut ?? offJumpCut();

export function baseName(name: string) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/**
 * Manages opening, importing, dropping, switching, discarding, and deleting projects/files/subtitles.
 * Guards async project opens with a monotonic sequence counter and resets all transient view state on switch.
 */
export function useProjectLifecycle({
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
  markPunctuated,
  setNotice,
  setSettings,
  setCrop,
  resetTrim,
  setJumpCut,
  setMethod,
  setVideoLang,
  setMusic,
  setVocals,
  setCustomText,
  resetViewState,
  setFaces,
  setTerms,
  withWords,
  beginProject,
  startProject,
  placeFrame,
}: {
  job: Job | null;
  model: ModelId;
  method: DecodingMethod;
  videoLang: LangChoice;
  music: boolean;
  vocals: boolean;
  saved: Project[];
  current: Project | null;
  needsMedia: boolean;
  openSaved: (id: string) => Promise<{ project: Project; file: File | null; handle: FileSystemFileHandle | null } | null>;
  fromHandle: (handle: FileSystemFileHandle) => Promise<File | null>;
  bind: (jobId: number, project: Project, file: File | null) => void;
  remove: (id: string) => Promise<void>;
  importFile: (f: File) => Promise<Project>;
  noteHandle: (f: File, handle: FileSystemFileHandle) => void;
  open: (file: File, options: DecodeOptions) => void;
  load: (p: Parameters<ReturnType<typeof import("./useTranscriber").useTranscriber>["load"]>[0]) => number;
  attach: (file: File) => void;
  clear: () => void;
  resetBurn: () => void;
  markPunctuated: (jobId: number) => void;
  setNotice: (n: string | null) => void;
  setSettings: React.Dispatch<React.SetStateAction<CaptionSettings>>;
  setCrop: (c: Crop | null) => void;
  resetTrim: (r?: TimeRange | null) => void;
  setJumpCut: (j: JumpCut) => void;
  setMethod: (m: DecodingMethod) => void;
  setVideoLang: (l: LangChoice) => void;
  setMusic: (on: boolean) => void;
  setVocals: (on: boolean) => void;
  setCustomText: (text: string) => void;
  resetViewState: () => void;
  setFaces: (f: Faces | null) => void;
  setTerms: (t: Term[]) => void;
  /** Decode options with the words to expect: the project's (`project`, the open one's by default) and the user's own. */
  withWords: (o: DecodeOptions, project?: Term[]) => DecodeOptions;
  /** Another project opens; `fromTemplate`: it starts from the default template, which is returned. */
  beginProject: (fromTemplate: boolean) => Template | null;
  /** A new project from a file or recording; returns the template whose frame it takes. */
  startProject: () => Template | null;
  placeFrame: (frame: Frame | null, file: File) => void;
}) {
  const [dragging, setDragging] = useState(false);
  /** The project's stored file handle, waiting for the user's permission. */
  const [pendingHandle, setPendingHandle] = useState<FileSystemFileHandle | null>(null);
  /** The last project file opened: picking its media starts in that folder. */
  const projectHandle = useRef<FileSystemFileHandle | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** Monotonic counter cancelling stale async project opens if the user switches again. */
  const openSeq = useRef(0);
  const savedRef = useRef(saved);
  savedRef.current = saved;

  const openProject = useCallback(
    async (id: string) => {
      const seq = ++openSeq.current;
      try {
        const r = await openSaved(id);
        if (!r || seq !== openSeq.current) return;
        const { project: p, file, handle } = r;
        resetBurn();
        resetViewState();
        setPendingHandle(handle);
        setNotice(
          file && !sameMedia(p.media, file)
            ? T.app.mediaChanged
            : null,
        );
        beginProject(false);
        setSettings(p.settings);
        setCrop(p.crop ?? null);
        setFaces(p.faces ?? null);
        setTerms(p.terms ?? []);
        resetTrim(p.trim ?? null);
        setJumpCut(p.jumpCut ?? offJumpCut());
        setMethod(p.method);
        setVideoLang(p.lang ?? "tr");
        setMusic(!!p.music);
        if (p.music) setVocals(!!p.vocals);
        const jobId = load({
          file,
          model: p.model ?? DEFAULT_MODEL,
          options: withWords(optionsFor(p.method, p.lang, p.music, p.vocals), p.terms),
          detectedLang: p.detectedLang,
          duration: p.duration,
          elapsed: p.elapsed,
          stoppedAt: p.stoppedAt,
          imported: p.imported,
          words: p.words,
          peaks: p.peaks,
          bands: p.bands,
          loudness: p.loudness ?? EMPTY_BANDS,
          translation: p.translation,
          speakers: p.speakers,
        });
        markPunctuated(jobId);
        bind(jobId, p, file);
      } catch {
        if (seq === openSeq.current) setNotice(T.app.projectFailed);
      }
    },
    [
      openSaved,
      resetBurn,
      resetViewState,
      setNotice,
      setSettings,
      setCrop,
      resetTrim,
      setJumpCut,
      setMethod,
      setVideoLang,
      setMusic,
      setVocals,
      load,
      markPunctuated,
      bind,
      beginProject,
      setFaces,
      setTerms,
      withWords,
    ],
  );

  const importProject = useCallback(
    async (f: File) => {
      try {
        const p = await importFile(f);
        await openProject(p.id);
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e));
      }
    },
    [importFile, openProject, setNotice],
  );

  const openSubtitle = useCallback(
    async (f: File) => {
      if (job?.recording) {
        setNotice(T.app.subtitleWhileRecording);
        return;
      }
      const seq = ++openSeq.current;
      let subs: Word[];
      try {
        subs = parseSubtitles(await readSubtitle(f), f.name);
      } catch (e) {
        if (seq === openSeq.current) {
          setNotice(e instanceof Error ? e.message : T.app.subtitleFailed);
        }
        return;
      }
      if (seq !== openSeq.current) return;
      const media = job?.file ? job : null;
      setNotice(null);
      setPendingHandle(null);
      resetViewState();
      // The media stays, and with it its frame and jump cut; the look is a new project's (with nothing open,
      // the one set up before it).
      if (job) {
        beginProject(true);
        setSettings(newProjectSettings());
      }
      resetBurn();
      const jobId = load({
        file: media?.file ?? null,
        model: job?.model ?? model,
        imported: f.name,
        options: optionsFor(method, videoLang, music, vocals),
        duration: media?.duration ?? null,
        elapsed: null,
        words: subs,
        peaks: media?.peaks ?? new Float32Array(0),
        bands: media?.bands ?? EMPTY_BANDS,
        loudness: media?.loudness ?? EMPTY_BANDS,
      });
      markPunctuated(jobId);
    },
    [job, model, method, videoLang, music, vocals, load, resetBurn, resetViewState, setNotice, setSettings, markPunctuated, beginProject],
  );

  const openFile = useCallback(
    (f: File, handle?: FileSystemFileHandle) => {
      if (isSubtitle(f.name)) {
        void openSubtitle(f);
        return;
      }
      if (f.name.toLowerCase().endsWith(PROJECT_EXT)) {
        projectHandle.current = handle ?? null;
        void importProject(f);
        return;
      }
      if (handle) noteHandle(f, handle);
      if (
        needsMedia &&
        (sameMedia(current?.media ?? null, f) ||
          confirm(T.app.otherMedia(f.name, current?.media?.name ?? "")))
      ) {
        setNotice(null);
        setPendingHandle(null);
        attach(f);
        return;
      }
      openSeq.current++;
      setPendingHandle(null);
      resetViewState();
      const template = startProject();
      resetBurn();
      setCrop(null);
      // The template's frame, once the file's picture size is known.
      if (template?.frame) placeFrame(template.frame, f);
      setFaces(null);
      // Words written in before any file was open are for this one; a project's stay with it.
      if (current) setTerms([]);
      resetTrim(null);
      // The language belongs to the file, not to the project before it.
      setVideoLang(DEFAULT_LANG);
      open(f, optionsFor(method, DEFAULT_LANG, music, vocals));
    },
    [
      startProject,
      placeFrame,
      setFaces,
      setTerms,
      open,
      method,
      music,
      vocals,
      resetBurn,
      resetViewState,
      openSubtitle,
      importProject,
      noteHandle,
      needsMedia,
      current,
      attach,
      setNotice,
      setCrop,
      resetTrim,
      setVideoLang,
    ],
  );

  const pickFile = useCallback(async () => {
    const w = window as PickerWindow;
    if (!w.showOpenFilePicker) return picker.current?.click();
    try {
      const startIn = needsMedia ? (pendingHandle ?? projectHandle.current) : null;
      const [h] = await w.showOpenFilePicker({
        id: "harfiyen-media",
        types: PICKER_TYPES,
        ...(startIn && { startIn }),
      });
      openFile(await h.getFile(), h);
    } catch (e) {
      if ((e as DOMException).name !== "AbortError") picker.current?.click();
    }
  }, [openFile, needsMedia, pendingHandle]);

  const allowHandle = useCallback(async () => {
    if (!pendingHandle) return;
    const file = await fromHandle(pendingHandle);
    if (file) {
      setPendingHandle(null);
      attach(file);
    } else {
      setPendingHandle(null);
      setNotice(T.app.fileGone);
    }
  }, [pendingHandle, fromHandle, attach, setNotice]);

  const newProject = useCallback(() => {
    openSeq.current++;
    setNotice(null);
    setPendingHandle(null);
    resetViewState();
    // No file yet: the frame comes with the template when one is opened.
    beginProject(true);
    setSettings(newProjectSettings());
    resetBurn();
    setCrop(null);
    setFaces(null);
    setTerms([]);
    resetTrim(null);
    setJumpCut(newProjectJumpCut());
    setCustomText("");
    setVideoLang(DEFAULT_LANG);
    clear();
  }, [setNotice, resetViewState, beginProject, setSettings, resetBurn, setCrop, setFaces, setTerms, resetTrim, setJumpCut, setCustomText, setVideoLang, clear]);

  const discardJob = useCallback(() => {
    if (!job) return;
    const worked = job.speed > 0 ? job.decoded / job.speed : 0;
    if (
      worked >= LONG_JOB_SEC &&
      !confirm(T.app.confirmDiscard(fmtDuration(job.decoded)))
    ) {
      return;
    }
    if (current && !current.words.length) void remove(current.id);
    newProject();
  }, [job, current, remove, newProject]);

  const deleteProject = useCallback(
    async (id: string) => {
      const wasOpen = current?.id === id;
      await remove(id);
      if (!wasOpen) return;
      const next = savedRef.current.find((p) => p.id !== id);
      if (next) void openProject(next.id);
      else newProject();
    },
    [current?.id, remove, openProject, newProject],
  );

  // The whole window is a drop target.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const f = e.dataTransfer!.files[0];
      if (!f) return;
      const item = [...e.dataTransfer!.items].find((i) => i.kind === "file");
      const handle = (item as HandleItem | undefined)?.getAsFileSystemHandle?.();
      if (!handle) return openFile(f);
      handle.then(
        (h) => openFile(f, h?.kind === "file" ? (h as FileSystemFileHandle) : undefined),
        () => openFile(f),
      );
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [openFile]);

  return {
    dragging,
    pendingHandle,
    setPendingHandle,
    picker,
    openProject,
    openFile,
    pickFile,
    allowHandle,
    newProject,
    discardJob,
    deleteProject,
  };
}
