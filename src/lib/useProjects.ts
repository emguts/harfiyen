import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_SETTINGS, type CaptionSettings } from "../captions/style";
import {
  analysisChanged,
  askPersist,
  canCopy,
  COPY_LIMIT,
  deleteProject,
  fileFromHandle,
  getMedia,
  getProject,
  listProjects,
  mediaInfo,
  projectFromFile,
  projectSummary,
  projectToFile,
  saveMedia,
  saveProject,
  stripExt,
  type Project,
  type ProjectAnalysis,
  type StoredMedia,
} from "./projectStore";
import type { Crop } from "./crop";
import type { JumpCut } from "./cuts";
import type { Faces } from "../faces";
import type { Term } from "./vocabulary";
import type { Job, TimeRange } from "./useTranscriber";
import { T } from "../i18n";

const LIVE_NAME = T.app2.liveRecording;

/** Something to save: a finished (or stopped) transcript, or a file waiting to be transcribed. */
const saveable = (j: Job | null): j is Job =>
  !!j && (j.status === "done" || j.status === "cancelled" || j.status === "idle") && (j.words.length > 0 || !!j.file);

/** What to tell the user when a project could not be written to the browser's storage. */
export function saveErrorMessage(e: unknown): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "QuotaExceededError")
    return T.errors.saveQuota;
  return T.errors.saveBlocked;
}

/** Saves the current job as a project as it changes, and opens saved ones. */
export function useProjects(
  job: Job | null,
  settings: CaptionSettings,
  crop: Crop | null,
  trim: TimeRange | null,
  jumpCut: JumpCut | null,
  faces: Faces | null,
  terms: Term[],
) {
  const [projects, setProjects] = useState<Project[]>([]);
  /** Why the last save failed; null once one succeeds. */
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The project behind the active job (inactive jobs are evicted on switch). */
  const byJob = useRef(new Map<number, Project>());
  /** The media already stored for the active job's project (inactive jobs are evicted on switch). */
  const storedFile = useRef(new Map<number, File>());
  /** Jobs whose project was deleted: not saved again. */
  const dropped = useRef(new Set<number>());
  /** File handles from the picker or a drop (Chromium), so media need no copy. */
  const handles = useRef(new WeakMap<File, FileSystemFileHandle>());
  /**
   * Per project object, the peaks/bands/loudness last written to (or read
   * from) the analysis store: autosave rewrites them only when they change.
   */
  const writtenAnalysis = useRef(new WeakMap<Project, ProjectAnalysis>());
  /** Pending debounced autosave, flushed on job switch, pagehide/beforeunload, or unmount. */
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<{ jobId: number; run: () => void } | null>(null);
  const activeJobId = useRef<number | null>(null);

  useEffect(() => {
    listProjects()
      .then(setProjects)
      .catch(() => {}); // No IndexedDB (e.g. some private windows): nothing is kept.
  }, []);

  const remember = useCallback((p: Project) => {
    const summary = projectSummary(p);
    setProjects((l) => [summary, ...l.filter((x) => x.id !== summary.id)]);
  }, []);

  const writeMedia = useCallback(async (p: Project, file: File, writeAnalysis: boolean) => {
    const handle = handles.current.get(file);
    let m: StoredMedia | null = null;
    if (handle) m = { kind: "handle", handle };
    else if ((p.live || file.size <= COPY_LIMIT) && (await canCopy(file.size))) m = { kind: "copy", file };
    p.media = mediaInfo(file);
    p.storage = m?.kind ?? "none";
    if (m) {
      try {
        await saveMedia({ ...p }, m, writeAnalysis);
        return;
      } catch {
        p.storage = "none"; // Over quota: the transcript is still saved.
      }
    }
    await saveProject({ ...p }, writeAnalysis);
  }, []);

  const cancelPendingSave = useCallback(() => {
    if (saveTimer.current !== null) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    pendingSave.current = null;
  }, []);

  const flushPendingSave = useCallback(() => {
    if (saveTimer.current !== null) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const pending = pendingSave.current;
    pendingSave.current = null;
    pending?.run();
  }, []);

  const evictExcept = useCallback((keepJobId: number | null) => {
    for (const k of byJob.current.keys()) {
      if (k !== keepJobId) byJob.current.delete(k);
    }
    for (const k of storedFile.current.keys()) {
      if (k !== keepJobId) storedFile.current.delete(k);
    }
  }, []);

  // Flush any pending 400ms autosave if the tab is closing or hidden, or when unmounting.
  useEffect(() => {
    const onHide = () => flushPendingSave();
    window.addEventListener("pagehide", onHide);
    window.addEventListener("beforeunload", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("beforeunload", onHide);
      flushPendingSave();
    };
  }, [flushPendingSave]);

  // Autosave, shortly after the last change.
  useEffect(() => {
    const nextJobId = job?.id ?? null;
    if (nextJobId !== activeJobId.current) {
      // Flush edits from the previous job before switching and evicting its RAM references.
      flushPendingSave();
      evictExcept(nextJobId);
      activeJobId.current = nextJobId;
    }
    if (!saveable(job) || dropped.current.has(job.id)) return;
    let p = byJob.current.get(job.id);
    if (!p) {
      const now = Date.now();
      p = {
        id: crypto.randomUUID(),
        name: stripExt((job.imported !== "tts" ? job.imported : undefined) ?? job.file?.name ?? LIVE_NAME),
        createdAt: now,
        updatedAt: now,
        live: job.live,
        model: job.model,
        method: job.options.method,
        duration: null,
        elapsed: null,
        words: [],
        peaks: job.peaks,
        bands: job.bands,
        loudness: job.loudness,
        settings,
        media: null,
        storage: "none",
      };
      byJob.current.set(job.id, p);
    }
    // A recording gets its file (and its name) after it has stopped.
    if (p.name === LIVE_NAME && job.file) p.name = stripExt(job.file.name);
    Object.assign(p, {
      updatedAt: Date.now(),
      model: job.model,
      imported: job.imported,
      method: job.options.method,
      lang: job.options.lang,
      detectedLang: job.detectedLang,
      music: job.options.music || undefined,
      vocals: (job.options.music && job.options.vocals) || undefined,
      duration: job.duration ?? job.decoded,
      elapsed: job.elapsed,
      stoppedAt: job.status === "cancelled" && !job.live ? job.decoded : undefined,
      words: job.words,
      peaks: job.peaks,
      bands: job.bands,
      loudness: job.loudness,
      translation: job.translation,
      speakers: job.speakers,
      settings,
      crop: crop ?? undefined,
      trim: trim ?? undefined,
      jumpCut: jumpCut ?? undefined,
      faces: faces ?? undefined,
      terms: terms.length ? terms : undefined,
    });
    const project = p;
    const file = job.file;
    const id = job.id;
    // Supersede an earlier debounced save for this same job.
    cancelPendingSave();
    const run = () => {
      if (dropped.current.has(id)) return;
      askPersist();
      const snapshot = { ...project };
      const analysis = { peaks: snapshot.peaks, bands: snapshot.bands, loudness: snapshot.loudness };
      const writeAnalysis = analysisChanged(writtenAnalysis.current.get(project), analysis);
      const media = file && storedFile.current.get(id) !== file;
      if (media && activeJobId.current === id) storedFile.current.set(id, file);
      (media ? writeMedia(snapshot, file, writeAnalysis) : saveProject(snapshot, writeAnalysis))
        .then(() => {
          if (writeAnalysis) writtenAnalysis.current.set(project, analysis);
          // Keep live project's storage/media flags in sync after writeMedia finishes.
          project.media = snapshot.media;
          project.storage = snapshot.storage;
          remember(snapshot);
          setSaveError(null);
        })
        .catch((e: unknown) => {
          console.warn("[harfiyen] project not saved", e);
          setSaveError(saveErrorMessage(e));
        });
    };
    pendingSave.current = { jobId: id, run };
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      const pending = pendingSave.current;
      pendingSave.current = null;
      pending?.run();
    }, 400);
  }, [job, settings, crop, trim, jumpCut, faces, terms, writeMedia, remember, flushPendingSave, cancelPendingSave, evictExcept]);

  /** A picked or dropped file came with a handle: keep it instead of a copy. */
  const noteHandle = useCallback((file: File, handle: FileSystemFileHandle) => {
    handles.current.set(file, handle);
  }, []);

  /**
   * Read a project and its media. Call from a click: a stored file handle
   * may need the user's permission again. `file` is null when the media
   * has to be picked again.
   */
  const open = useCallback(async (id: string) => {
    const project = await getProject(id);
    if (!project) return null;
    const m = project.storage === "none" ? undefined : await getMedia(id).catch(() => undefined);
    let file: File | null = null;
    if (m?.kind === "copy") file = m.file;
    else if (m?.kind === "handle") {
      file = await fileFromHandle(m.handle);
      if (file) handles.current.set(file, m.handle);
    }
    /** Without a click in progress, the handle may still need the user's permission. */
    const handle = !file && m?.kind === "handle" ? m.handle : null;
    return { project, file, handle };
  }, []);

  /** The file behind a stored handle, from a click (permission). */
  const fromHandle = useCallback(async (handle: FileSystemFileHandle) => {
    const file = await fileFromHandle(handle);
    if (file) handles.current.set(file, handle);
    return file;
  }, []);

  /** The job now shows this project. */
  const bind = useCallback(
    (jobId: number, project: Project, file: File | null) => {
      if (activeJobId.current !== jobId) {
        flushPendingSave();
        evictExcept(jobId);
        activeJobId.current = jobId;
      }
      byJob.current.set(jobId, project);
      // Opened from storage: its analysis is already there.
      writtenAnalysis.current.set(project, { peaks: project.peaks, bands: project.bands, loudness: project.loudness });
      if (file) storedFile.current.set(jobId, file);
    },
    [flushPendingSave, evictExcept],
  );

  const remove = useCallback(
    async (id: string) => {
      for (const [jobId, p] of byJob.current) {
        if (p.id !== id) continue;
        if (pendingSave.current?.jobId === jobId) cancelPendingSave();
        byJob.current.delete(jobId);
        storedFile.current.delete(jobId);
        dropped.current.add(jobId);
      }
      setProjects((l) => l.filter((x) => x.id !== id));
      await deleteProject(id).catch(() => {});
    },
    [cancelPendingSave],
  );

  const rename = useCallback(
    async (id: string, name: string) => {
      name = name.trim();
      if (!name) return;
      // A rename never touches the analysis: a project not open is read without it.
      const p = [...byJob.current.values()].find((x) => x.id === id) ?? (await getProject(id, false).catch(() => undefined));
      if (!p || p.name === name) return;
      p.name = name;
      p.updatedAt = Date.now();
      remember(p);
      await saveProject({ ...p }, false).then(
        () => setSaveError(null),
        (e: unknown) => setSaveError(saveErrorMessage(e)),
      );
    },
    [remember],
  );

  /** Store a project file; an existing copy of the same project keeps its media. */
  const importFile = useCallback(
    async (f: File) => {
      const p = projectFromFile(await f.text(), DEFAULT_SETTINGS);
      const existing = await getProject(p.id, false).catch(() => undefined);
      if (existing) {
        p.storage = existing.storage;
        p.media = existing.media ?? p.media;
      }
      await saveProject(p, true);
      remember(p);
      return p;
    },
    [remember],
  );

  /** The open project, once the job has been opened or saved. */
  const current = job ? (byJob.current.get(job.id) ?? null) : null;
  const exportText = useCallback(() => {
    const p = job && byJob.current.get(job.id);
    return p ? projectToFile(p) : null;
  }, [job]);

  return { projects, saveError, current, saveable: saveable(job), noteHandle, open, fromHandle, bind, remove, rename, importFile, exportText };
}
