// Projects live in IndexedDB: the transcript and style in one store, the
// waveform/bands/loudness analysis in its own (so autosaving an edit, or
// listing projects, never clones megabytes of audio data), the media in
// another, so the project list never loads a video.
// Fonts the user adds sit in a third store, shared by every project; the
// user's logo and background photo in a fourth, also shared. A project's dub has a fifth, so
// neither the list nor the project itself loads its audio.
//
// Media is kept one of two ways: a file handle (Chromium; no copy, the file
// stays where it is) or a copy of the file (other browsers, recordings).
// Files too large to copy are linked again by hand when the project opens.

import type { UserFont } from "../captions/fonts";
import type { CaptionSettings } from "../captions/style";
import type { DecodingMethod, LangChoice, SpeechLang, Word } from "../engine";
import { isMtLang, SPEECH_LANGS } from "../engine/languages";
import { readCrop, type Crop } from "./crop";
import { readFaces, type Faces } from "../faces";
import { readTerms, type Term } from "./vocabulary";
import { readJumpCut, type JumpCut } from "./cuts";
import { DEFAULT_MODEL, isModelId, type ModelId } from "../models";
import { readSpeakers, type Speakers } from "./speakers";
import type { Translation } from "./translation";
import type { TimeRange } from "./useTranscriber";
import type { DubOverflow, Voice } from "../worker/tts.worker";
import { T } from "../i18n";

export interface MediaInfo {
  name: string;
  size: number;
  type: string;
  lastModified: number;
}

export type MediaStorage = "handle" | "copy" | "none";

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Made from the microphone. */
  live: boolean;
  /** Missing in projects saved before there was a choice (seda). */
  model?: ModelId;
  /** Made from this subtitle file, not transcribed. */
  imported?: string;
  method: DecodingMethod;
  /** The language spoken in the media; missing in projects from before there was a choice (Turkish). */
  lang?: LangChoice;
  /** With lang "auto": the language Whisper heard most (a Whisper code). */
  detectedLang?: string;
  /** Transcribed in music mode; missing when not, and in projects from before there was one. */
  music?: boolean;
  /** Music mode heard the separated vocals; missing when not. */
  vocals?: boolean;
  duration: number | null;
  elapsed: number | null;
  /** The transcription was stopped here and can be continued; missing when it finished. */
  stoppedAt?: number;
  words: Word[];
  peaks: Float32Array;
  bands: Float32Array;
  /** Missing in projects saved before "Sesle vurgula". */
  loudness?: Float32Array;
  translation?: Translation;
  /** Who speaks when; missing when the speakers were never told apart. */
  speakers?: Speakers;
  settings: CaptionSettings;
  /** The part of the picture shown and exported; missing shows all of it. */
  crop?: Crop;
  /** The part of the media used (transcribed, played, exported); missing for all of it. */
  trim?: TimeRange;
  /** Cutting out the quiet between words; missing when it was never turned on. */
  jumpCut?: JumpCut;
  /** Where the faces of the video are; missing when they were never looked for. */
  faces?: Faces;
  /** The words of this project the models do not know ("Özel kelimeler"); missing when there are none. */
  terms?: Term[];
  media: MediaInfo | null;
  storage: MediaStorage;
}

/** What the media store holds for a project. */
export type StoredMedia = { kind: "copy"; file: File } | { kind: "handle"; handle: FileSystemFileHandle };

/** Copies above this stay on disk only; the user picks the file again. */
export const COPY_LIMIT = 1024 ** 3;

const DB_NAME = "harfiyen";
const PROJECTS = "projects";
const MEDIA = "media";
const FONTS = "fonts";
/** Single files kept by name (the logo, the background photo). */
const ASSETS = "assets";
const DUBS = "dubs";
/** A project's audio analysis (peaks, bands, loudness), by project id. */
const ANALYSIS = "analysis";
const DB_VERSION = 5;

/** The heavy, rarely changing part of a project, kept apart from its record. */
export interface ProjectAnalysis {
  peaks: Float32Array;
  bands: Float32Array;
  loudness?: Float32Array;
}

/**
 * A project as the projects store holds it: without its analysis. Records
 * saved before version 5 may still carry it inline (see getProject).
 */
type StoredProject = Omit<Project, "peaks" | "bands" | "loudness"> & Partial<ProjectAnalysis>;

/** The record to store: the project without its analysis. */
export function projectRecord(p: Project): StoredProject {
  const { peaks: _p, bands: _b, loudness: _l, ...rest } = p;
  return rest;
}

/** The analysis of a project, as the analysis store holds it. */
export const projectAnalysis = (p: Pick<Project, "peaks" | "bands" | "loudness">): ProjectAnalysis => ({
  peaks: p.peaks,
  bands: p.bands,
  ...(p.loudness && { loudness: p.loudness }),
});

/** Both empty counts as the same: a missing loudness and an empty one store alike. */
const sameArray = (a: Float32Array | undefined, b: Float32Array | undefined) =>
  a === b || (!a?.length && !b?.length);

/** The analysis differs from the one last written (or none was). */
export const analysisChanged = (written: ProjectAnalysis | undefined, p: ProjectAnalysis) =>
  !written || !sameArray(written.peaks, p.peaks) || !sameArray(written.bands, p.bands) || !sameArray(written.loudness, p.loudness);

/** Inline analysis of a pre-version-5 record, if it has any. */
const inlineAnalysis = (r: StoredProject): ProjectAnalysis | undefined =>
  r.peaks || r.bands || r.loudness
    ? { peaks: r.peaks ?? new Float32Array(0), bands: r.bands ?? new Float32Array(0), ...(r.loudness && { loudness: r.loudness }) }
    : undefined;

const EMPTY_WORDS: Word[] = [];
const EMPTY_F32 = new Float32Array(0);

/**
 * Strip heavy transcript/waveform/translation/speaker payloads from a project for
 * lightweight list display without retaining megabytes per project in React state.
 * Full project data is fetched on demand via `getProject(id)`.
 */
export function projectSummary(p: Project): Project {
  return {
    id: p.id,
    name: p.name,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    live: p.live,
    model: p.model,
    imported: p.imported,
    method: p.method,
    lang: p.lang,
    detectedLang: p.detectedLang,
    music: p.music,
    vocals: p.vocals,
    duration: p.duration,
    elapsed: p.elapsed,
    stoppedAt: p.stoppedAt,
    words: EMPTY_WORDS,
    peaks: EMPTY_F32,
    bands: EMPTY_F32,
    settings: p.settings,
    crop: p.crop,
    trim: p.trim,
    jumpCut: p.jumpCut,
    media: p.media,
    storage: p.storage,
  };
}

let db: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      if (e.oldVersion < 1) {
        req.result.createObjectStore(PROJECTS, { keyPath: "id" });
        req.result.createObjectStore(MEDIA);
      }
      if (e.oldVersion < 2) req.result.createObjectStore(FONTS, { keyPath: "id" });
      if (e.oldVersion < 3) req.result.createObjectStore(ASSETS);
      if (e.oldVersion < 4) req.result.createObjectStore(DUBS);
      if (e.oldVersion < 5) {
        const analysis = req.result.createObjectStore(ANALYSIS);
        // Move the analysis out of existing records, one record at a time.
        if (e.oldVersion >= 1) {
          const cursorReq = req.transaction!.objectStore(PROJECTS).openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const r = cursor.value as StoredProject;
            const a = inlineAnalysis(r);
            if (a) {
              analysis.put(a, r.id);
              const { peaks: _p, bands: _b, loudness: _l, ...rest } = r;
              cursor.update(rest);
            }
            cursor.continue();
          };
        }
      }
    };
    req.onsuccess = () => {
      // A newer tab wants to upgrade: step aside, open again on next use.
      req.result.onversionchange = () => {
        req.result.close();
        db = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    db = null; // Try again next time (e.g. a blocked upgrade).
    throw e;
  });
  return db;
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => void): Promise<void> {
  const t = (await open()).transaction(stores, mode);
  fn(t);
  await new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
}

/**
 * List saved projects as lightweight metadata summaries (newest first).
 * Only the projects store is read: the analysis (waveform, bands, loudness)
 * lives apart and is never loaded here. Iterates via cursor so word lists are
 * discarded per record instead of held for every project at once.
 */
export async function listProjects(): Promise<Project[]> {
  const t = (await open()).transaction(PROJECTS);
  const store = t.objectStore(PROJECTS);
  const summaries: Project[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      summaries.push(projectSummary(cursor.value as Project));
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * A saved project. With `withAnalysis` (the default) its peaks, bands and
 * loudness are read from the analysis store (or, for a record saved before
 * there was one, from the record itself); without, they are left empty.
 */
export async function getProject(id: string, withAnalysis = true): Promise<Project | undefined> {
  const t = (await open()).transaction(withAnalysis ? [PROJECTS, ANALYSIS] : [PROJECTS]);
  const [r, stored] = await Promise.all([
    done(t.objectStore(PROJECTS).get(id) as IDBRequest<StoredProject | undefined>),
    withAnalysis
      ? done(t.objectStore(ANALYSIS).get(id) as IDBRequest<ProjectAnalysis | undefined>)
      : Promise.resolve(undefined),
  ]);
  if (!r) return undefined;
  const a = withAnalysis ? (stored ?? inlineAnalysis(r)) : undefined;
  const p: Project = {
    ...projectRecord(r as Project),
    peaks: a?.peaks ?? EMPTY_F32,
    bands: a?.bands ?? EMPTY_F32,
    loudness: a?.loudness,
  };
  // A record the upgrade did not move (should not happen): move it now, so
  // later saves without the analysis cannot lose it.
  if (withAnalysis && !stored && a) await saveProject(p, true).catch(() => {});
  return p;
}

/** Write the project's analysis too: only when it is new or has changed. */
function putProject(t: IDBTransaction, p: Project, writeAnalysis: boolean) {
  t.objectStore(PROJECTS).put(projectRecord(p));
  if (writeAnalysis) t.objectStore(ANALYSIS).put(projectAnalysis(p), p.id);
}

/**
 * Save a project's record; its analysis (peaks, bands, loudness) only with
 * `writeAnalysis`, so frequent edits do not rewrite megabytes of audio data.
 */
export const saveProject = (p: Project, writeAnalysis: boolean) =>
  tx(writeAnalysis ? [PROJECTS, ANALYSIS] : [PROJECTS], "readwrite", (t) => putProject(t, p, writeAnalysis));

export async function getMedia(id: string): Promise<StoredMedia | undefined> {
  const t = (await open()).transaction(MEDIA);
  return done(t.objectStore(MEDIA).get(id) as IDBRequest<StoredMedia | undefined>);
}

/** Store the media and record how, in one transaction. */
export const saveMedia = (p: Project, m: StoredMedia, writeAnalysis: boolean) =>
  tx(writeAnalysis ? [PROJECTS, MEDIA, ANALYSIS] : [PROJECTS, MEDIA], "readwrite", (t) => {
    t.objectStore(MEDIA).put(m, p.id);
    putProject(t, p, writeAnalysis);
  });

export const deleteProject = (id: string) =>
  tx([PROJECTS, MEDIA, DUBS, ANALYSIS], "readwrite", (t) => {
    t.objectStore(PROJECTS).delete(id);
    t.objectStore(MEDIA).delete(id);
    t.objectStore(DUBS).delete(id);
    t.objectStore(ANALYSIS).delete(id);
  });

/** A project's dub as stored: its speech at DUB_RATE in 16 bits, and what it was made from (see useDubber). */
export interface StoredDub {
  voice: Voice;
  /** Per speaker, the voice they were read in, when the speakers were read in different voices. */
  voices?: Voice[];
  /** dubKey() of the words it reads. */
  key: string;
  end: number;
  duration: number;
  overflow: DubOverflow | null;
  elapsed: number;
  clips: { line: number; start: number; audio: Int16Array }[];
}

export async function getDub(id: string): Promise<StoredDub | undefined> {
  const t = (await open()).transaction(DUBS);
  return done(t.objectStore(DUBS).get(id) as IDBRequest<StoredDub | undefined>);
}

export const saveDub = (id: string, d: StoredDub) => tx([DUBS], "readwrite", (t) => t.objectStore(DUBS).put(d, id));

export async function listFonts(): Promise<UserFont[]> {
  const t = (await open()).transaction(FONTS);
  const all = await done(t.objectStore(FONTS).getAll() as IDBRequest<UserFont[]>);
  return all.sort((a, b) => a.addedAt - b.addedAt);
}

export const saveFont = (f: UserFont) => tx([FONTS], "readwrite", (t) => t.objectStore(FONTS).put(f));

export const deleteFont = (id: string) => tx([FONTS], "readwrite", (t) => t.objectStore(FONTS).delete(id));

/** One of the user's images (the logo, the background photo): the file as added, by name. */
export interface StoredImage {
  name: string;
  blob: Blob;
}

export type AssetKey = "logo" | "photo";

export async function getAsset(key: AssetKey): Promise<StoredImage | undefined> {
  const t = (await open()).transaction(ASSETS);
  return done(t.objectStore(ASSETS).get(key) as IDBRequest<StoredImage | undefined>);
}

export const saveAsset = (key: AssetKey, l: StoredImage) =>
  tx([ASSETS], "readwrite", (t) => t.objectStore(ASSETS).put(l, key));

export const deleteAsset = (key: AssetKey) => tx([ASSETS], "readwrite", (t) => t.objectStore(ASSETS).delete(key));

/** Room for a copy of `bytes`, leaving some headroom. */
export async function canCopy(bytes: number): Promise<boolean> {
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return quota - usage > bytes * 1.1 + 50_000_000;
  } catch {
    return true; // No estimate: try, a quota error just skips the copy.
  }
}

let persistAsked = false;
/** Ask the browser not to evict projects when space runs low. */
export function askPersist() {
  if (persistAsked) return;
  persistAsked = true;
  void navigator.storage?.persist?.().catch(() => {});
}

/** "röportaj.mp4" -> "röportaj": projects are named after their file. */
export function stripExt(name: string) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/** Older projects kept the file name with its extension. */
export const projectTitle = (p: Project) => (p.media && p.name === p.media.name ? stripExt(p.name) : p.name);

export const mediaInfo = (f: File): MediaInfo => ({
  name: f.name,
  size: f.size,
  type: f.type,
  lastModified: f.lastModified,
});

/** The picked file looks like the one the project was made from. */
export const sameMedia = (m: MediaInfo | null, f: File) => !m || m.size === f.size;

// ---- File System Access (Chromium) ----

type Permission = "granted" | "denied" | "prompt";
type HandlePermissions = {
  queryPermission?: (d: { mode: "read" }) => Promise<Permission>;
  requestPermission?: (d: { mode: "read" }) => Promise<Permission>;
};

/**
 * The file behind a stored handle. Must run from a click: asking for
 * permission again needs a user gesture. Null when it is gone or refused.
 */
export async function fileFromHandle(handle: FileSystemFileHandle): Promise<File | null> {
  try {
    const h = handle as FileSystemFileHandle & HandlePermissions;
    let state = (await h.queryPermission?.({ mode: "read" })) ?? "granted";
    if (state === "prompt") state = (await h.requestPermission?.({ mode: "read" })) ?? "denied";
    return state === "granted" ? await handle.getFile() : null;
  } catch {
    return null; // Moved, deleted or renamed.
  }
}

// ---- Project file (.harfiyen) ----

export const PROJECT_EXT = ".harfiyen";
const FORMAT = "harfiyen-project";

function toBase64(a: Float32Array): string {
  const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: unknown): Float32Array {
  if (typeof s !== "string" || !s) return new Float32Array(0);
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length - (bin.length % 4));
  for (let i = 0; i < bytes.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

/** The project as a portable file. The media is not included. */
export function projectToFile(p: Project): string {
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return JSON.stringify({
    format: FORMAT,
    version: 1,
    id: p.id,
    name: p.name,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    live: p.live,
    model: p.model,
    imported: p.imported,
    method: p.method,
    ...(p.lang && p.lang !== "tr" && { lang: p.lang }),
    ...(p.lang === "auto" && p.detectedLang && { detectedLang: p.detectedLang }),
    ...(p.music && { music: true }),
    ...(p.music && p.vocals && { vocals: true }),
    duration: p.duration,
    elapsed: p.elapsed,
    ...(p.stoppedAt !== undefined && { stoppedAt: p.stoppedAt }),
    media: p.media,
    settings: p.settings,
    ...(p.crop && { crop: p.crop }),
    ...(p.trim && { trim: p.trim }),
    ...(p.jumpCut && { jumpCut: p.jumpCut }),
    ...(p.faces && { faces: p.faces }),
    ...(p.terms?.length && { terms: p.terms }),
    words: p.words.map((w) => ({
      text: w.text,
      start: r(w.start),
      end: r(w.end),
      ...(w.cue && { cue: true }),
      ...(typeof w.cut === "boolean" && { cut: w.cut }),
      ...(typeof w.cutGap === "boolean" && { cutGap: w.cutGap }),
    })),
    ...(p.translation && {
      translation: {
        lang: p.translation.lang,
        source: p.translation.source,
        words: p.translation.words.map((w) => ({
          text: w.text,
          start: r(w.start),
          end: r(w.end),
          ...(w.cue && { cue: true }),
        })),
      },
    }),
    ...(p.speakers && {
      speakers: {
        names: p.speakers.names,
        turns: p.speakers.turns.map((t) => ({ start: r(t.start), end: r(t.end), speaker: t.speaker })),
        ...(p.speakers.voices && { voices: p.speakers.voices }),
      },
    }),
    peaks: toBase64(p.peaks),
    bands: toBase64(p.bands),
    ...(p.loudness?.length && { loudness: toBase64(p.loudness) }),
  });
}

/** A trim read back from a project file; undefined when missing or not a range. */
function readTrim(x: unknown): TimeRange | undefined {
  const r = x as Partial<TimeRange> | null;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  return r && ok(r.start) && ok(r.end) && r.end > r.start ? { start: r.start, end: r.end } : undefined;
}

/** Read a project file; throws a readable message when it is not one. */
export function projectFromFile(text: string, defaults: CaptionSettings): Project {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(text);
  } catch {
    throw new Error(T.errors.projectUnreadable);
  }
  if (d?.format !== FORMAT || !Array.isArray(d.words)) throw new Error(T.errors.notProject);
  if (typeof d.version !== "number" || d.version > 1)
    throw new Error(T.errors.newerProject);
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const readWords = (list: unknown) =>
    (Array.isArray(list) ? (list as Record<string, unknown>[]) : [])
      .filter((w) => typeof w?.text === "string" && num(w.start) !== null && num(w.end) !== null)
      .map((w): Word => ({
        text: w.text as string,
        start: w.start as number,
        end: w.end as number,
        ...(w.cue === true && { cue: true }),
        ...(typeof w.cut === "boolean" && { cut: w.cut }),
        ...(typeof w.cutGap === "boolean" && { cutGap: w.cutGap }),
      }));
  const words = readWords(d.words);
  const t = d.translation as Record<string, unknown> | undefined;
  const translation: Translation | undefined =
    typeof t?.lang === "string" && isMtLang(t.lang) && typeof t.source === "string"
      ? { lang: t.lang, source: t.source, words: readWords(t.words) }
      : undefined;
  const media = d.media as MediaInfo | null;
  const now = Date.now();
  return {
    id: typeof d.id === "string" && d.id ? d.id : crypto.randomUUID(),
    name: typeof d.name === "string" && d.name ? d.name : T.errors.untitled,
    createdAt: num(d.createdAt) ?? now,
    updatedAt: now,
    live: d.live === true,
    model: isModelId(d.model) ? d.model : DEFAULT_MODEL,
    imported: typeof d.imported === "string" ? d.imported : undefined,
    method: (d.method as DecodingMethod) ?? "beam-lm",
    lang:
      d.lang === "auto"
        ? "auto"
        : SPEECH_LANGS.some((l) => l.code === d.lang && l.code !== "tr")
          ? (d.lang as SpeechLang)
          : undefined,
    detectedLang:
      d.lang === "auto" && typeof d.detectedLang === "string" && /^[a-z]{2,3}$/.test(d.detectedLang) ? d.detectedLang : undefined,
    music: d.music === true || undefined,
    vocals: (d.music === true && d.vocals === true) || undefined,
    duration: num(d.duration),
    elapsed: num(d.elapsed),
    stoppedAt: num(d.stoppedAt) ?? undefined,
    words,
    peaks: fromBase64(d.peaks),
    bands: fromBase64(d.bands),
    loudness: fromBase64(d.loudness),
    translation,
    speakers: readSpeakers(d.speakers),
    settings: { ...defaults, ...(d.settings as Partial<CaptionSettings>) },
    crop: readCrop(d.crop) ?? undefined,
    trim: readTrim(d.trim),
    jumpCut: readJumpCut(d.jumpCut),
    faces: readFaces(d.faces),
    terms: readTerms(d.terms),
    media: media && typeof media.name === "string" && typeof media.size === "number" ? media : null,
    storage: "none",
  };
}
