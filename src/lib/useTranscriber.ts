import { useCallback, useEffect, useRef, useState } from "react";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import type { DecodeOptions, Word } from "../engine";
import { DEFAULT_MODEL, isModelId, modelFileUrl, modelInfo, MODELS, type ModelId } from "../models";
import { allCached, desktop } from "../worker/modelStore";
import { BAND_RATE, PEAK_STEP, type AlignSpan, type FromWorker, type ProviderChoice, type ToWorker } from "../worker/protocol";
import { decodeWithAudioContext } from "./decodeFallback";
import { sharedPcm } from "./sharedPcm";
import { LiveMeter, type AuraLevels } from "../render/aura";
import { MicError, startMicrophone, type Microphone } from "./microphone";
import type { Speakers } from "./speakers";
import { readStorage, writeStorage } from "./storage";
import { unloadAndTerminate } from "./terminateWorker";
import { watchWorker } from "./useIdleWorker";
import type { Translation } from "./translation";

/** Unload and terminate the idle ASR worker after 20s so its WASM/WebGPU memory is reclaimed quickly. */
const IDLE_MS = 20_000;

export type EngineState =
  | { phase: "idle" }
  | { phase: "downloading"; loaded: number; total: number; fromCache: boolean }
  | { phase: "compiling" }
  | { phase: "ready"; provider: "webgpu" | "wasm"; gpu: string | null; fallbackReason: string | null }
  | { phase: "error"; message: string };

/** `idle`: a file is open but not transcribed yet (it waits for "Yazıya dök"). */
export type JobStatus = "idle" | "running" | "done" | "cancelled" | "error";

/** A stretch of the file in seconds. */
export interface TimeRange {
  start: number;
  end: number;
}

/** The vocal separation model of music mode, loaded on the first job that uses it. */
export type VocalsState =
  | { phase: "idle" | "ready" }
  | { phase: "download"; loaded: number; total: number; fromCache: boolean };

export type PunctState =
  | { phase: "idle" }
  | { phase: "download" | "run"; done: number; total: number }
  | { phase: "error"; message: string };

export interface Job {
  id: number;
  /** For live jobs, the recording; set once recording has stopped. */
  file: File | null;
  /** Microphone job: `recording` while the mic is open. */
  live: boolean;
  recording: boolean;
  /** The model that wrote the transcript. */
  model: ModelId;
  /** Name of the subtitle file the words came from; then no model wrote them. */
  imported?: string;
  options: DecodeOptions;
  /** Language "auto": the language Whisper heard most (a Whisper code); see transcriptLang. */
  detectedLang?: string;
  status: JobStatus;
  duration: number | null;
  decoded: number;
  words: Word[];
  tentative: Word[];
  peaks: Float32Array;
  /** Aura band levels (low, mid, high interleaved at BAND_RATE). */
  bands: Float32Array;
  /** Speech loudness at BAND_RATE, for "Sesle vurgula"; empty in projects saved before it. */
  loudness: Float32Array;
  speed: number;
  elapsed: number | null;
  error: string | null;
  translation?: Translation;
  /** Who speaks when, once the speakers were told apart. */
  speakers?: Speakers;
  /** Where the current run started in the file: 0, the range's start, or where a stopped job was continued from. */
  startAt?: number;
  /** The part of the file being transcribed; missing for all of it. */
  range?: TimeRange;
}

/** A stopped file job can go on from where it stopped. */
export const canResume = (j: Job | null): j is Job & { file: File } =>
  !!j &&
  j.status === "cancelled" &&
  !j.live &&
  !!j.file &&
  !j.imported &&
  j.decoded < (j.range?.end ?? j.duration ?? Infinity) - 0.5;

/** A continued job (not its first run), which is already saved as a project. */
export const isContinued = (j: Job) => !!j.startAt && j.startAt !== j.range?.start;

const PROVIDER_KEY = "harfiyen.provider";
const MODEL_KEY = "harfiyen.model";

function loadModel(): ModelId {
  const v = readStorage(MODEL_KEY);
  return isModelId(v) ? v : DEFAULT_MODEL;
}

/** True if the model's files and the ONNX runtime are in the cache, so loading costs no download. */
export function modelIsCached(id: ModelId) {
  const m = modelInfo(id);
  return allCached(
    desktop
      ? m.files.map((f) => modelFileUrl(m, f))
      : [...m.files.map((f) => modelFileUrl(m, f)), ortWasmUrl],
  );
}

/** Which speech models are completely stored in the cache and ready for offline use. */
export async function cachedSpeechModels(): Promise<Set<ModelId>> {
  const flags = await Promise.all(MODELS.map((m) => modelIsCached(m.id)));
  return new Set(MODELS.filter((_, i) => flags[i]).map((m) => m.id));
}

function loadProvider(): ProviderChoice {
  const v = readStorage(PROVIDER_KEY);
  return v === "webgpu" || v === "wasm" ? v : "auto";
}

const GPU_FAILED = "Ekran kartı (WebGPU) hata verdi, işlemci (WASM) kullanılıyor.";

const EMPTY_F32 = new Float32Array(0);

/**
 * Amortized O(1) growable Float32Array buffer to avoid O(N²) full-array copies on every
 * 150ms transcription progress tick. `view()` returns a zero-copy subarray whose fresh
 * wrapper identity still notifies React memoization/effects; `compactAndClear()` trims
 * excess capacity once the job finishes.
 */
class GrowableF32 {
  private buf: Float32Array = EMPTY_F32;
  private len = 0;

  reset(initialLength = 0) {
    this.buf = initialLength > 0 ? new Float32Array(initialLength) : EMPTY_F32;
    this.len = initialLength;
  }

  initFrom(src: Float32Array) {
    if (!src.length) {
      this.reset(0);
      return;
    }
    this.buf = new Float32Array(src.length);
    this.buf.set(src);
    this.len = src.length;
  }

  append(chunk: Float32Array) {
    if (!chunk.length) return;
    const needed = this.len + chunk.length;
    if (needed > this.buf.length) {
      const cap = Math.max(256, this.buf.length * 2, needed);
      const next = new Float32Array(cap);
      if (this.len > 0) next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len = needed;
  }

  view(): Float32Array {
    return this.len === 0 ? EMPTY_F32 : this.buf.subarray(0, this.len);
  }

  compactAndClear(): Float32Array {
    const out = this.len === 0 ? EMPTY_F32 : this.buf.slice(0, this.len);
    this.buf = EMPTY_F32;
    this.len = 0;
    return out;
  }
}

/**
 * Transcribe `file` from `startAt`: from the audio the waveform worker already decoded when there is
 * some (shared, or copied when the page is not cross-origin isolated), else the worker decodes the
 * file. Music mode separates the vocals from the file's own stereo audio, so it always decodes.
 */
function transcribeMessage(jobId: number, file: File, options: DecodeOptions, startAt: number, endAt?: number): ToWorker {
  const pcm = options.vocals ? null : sharedPcm(file);
  return pcm
    ? { type: "transcribe-pcm", jobId, pcm, sampleRate: 16000, options, startAt, endAt }
    : { type: "transcribe", jobId, file, options, startAt, endAt };
}

export function useTranscriber() {
  const workerRef = useRef<Worker | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [engine, setEngine] = useState<EngineState>({ phase: "idle" });
  const engineRef = useRef<EngineState>(engine);
  /** Waiting for the model; each resolves with whether it became ready. */
  const readyWaiters = useRef<((ok: boolean) => void)[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const jobRef = useRef<Job | null>(null);
  const [punct, setPunct] = useState<PunctState>({ phase: "idle" });
  const [vocals, setVocals] = useState<VocalsState>({ phase: "idle" });
  const punctWaiters = useRef(new Map<number, { resolve: (w: string[]) => void; reject: (e: Error) => void }>());
  const nextPunctId = useRef(1);
  type Aligned = ({ start: number; end: number }[] | null)[];
  const alignWaiters = useRef(new Map<number, { resolve: (s: Aligned) => void; reject: (e: Error) => void }>());
  const nextAlignId = useRef(1);
  /** A pasted text being timed in the audio: spans done of total, or null. */
  const [aligning, setAligning] = useState<{ done: number; total: number } | null>(null);
  const nextId = useRef(1);
  /** The user's choice; the worker may run on the CPU anyway after a GPU failure. */
  const [provider, setProviderState] = useState<ProviderChoice>(loadProvider);
  const workerProvider = useRef<ProviderChoice>(provider);
  const [model, setModelState] = useState<ModelId>(loadModel);
  const workerModel = useRef<ModelId>(model);
  const cpuReason = useRef<string | undefined>(undefined);
  const onGpuFailure = useRef(() => {});
  /** The worker failed to load or died: `message` says so. */
  const onWorkerCrash = useRef((_message: string) => {});
  const mic = useRef<Microphone | null>(null);
  /** A microphone start waiting for the model; bumping the ticket abandons it. */
  const [liveWaiting, setLiveWaiting] = useState(false);
  const liveWaitingRef = useRef(false);
  const liveTicket = useRef(0);

  /** Growable buffers backing the currently running job's peaks/bands/loudness. */
  const bufJobId = useRef<number | null>(null);
  const peaksBuf = useRef(new GrowableF32());
  const bandsBuf = useRef(new GrowableF32());
  const loudnessBuf = useRef(new GrowableF32());

  const clearBuffers = useCallback(() => {
    bufJobId.current = null;
    peaksBuf.current.reset(0);
    bandsBuf.current.reset(0);
    loudnessBuf.current.reset(0);
  }, []);

  const update = useCallback((id: number, fn: (j: Job) => Job) => {
    const cur = jobRef.current;
    if (!cur || cur.id !== id) return;
    const next = fn(cur);
    jobRef.current = next;
    setJob(next);
  }, []);

  const setEngineState = useCallback((e: EngineState) => {
    engineRef.current = e;
    setEngine(e);
  }, []);

  const settleReady = useCallback((ok: boolean) => {
    const waiters = readyWaiters.current;
    readyWaiters.current = [];
    waiters.forEach((r) => r(ok));
  }, []);

  const clearIdle = useCallback(() => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
  }, []);

  const isBusy = useCallback(
    () =>
      jobRef.current?.status === "running" ||
      !!mic.current ||
      liveWaitingRef.current ||
      punctWaiters.current.size > 0 ||
      alignWaiters.current.size > 0 ||
      engineRef.current.phase === "downloading" ||
      engineRef.current.phase === "compiling",
    [],
  );

  /** Gracefully unload ONNX/WebGPU sessions and terminate the ASR worker if idle. */
  const releaseWorker = useCallback(() => {
    if (isBusy()) return;
    clearIdle();
    const w = workerRef.current;
    if (!w) return;
    workerRef.current = null;
    w.onmessage = null;
    unloadAndTerminate(w);
    settleReady(false);
    setVocals({ phase: "idle" });
    setEngineState({ phase: "idle" });
  }, [isBusy, clearIdle, settleReady, setEngineState]);

  const armIdle = useCallback(() => {
    clearIdle();
    if (!workerRef.current || isBusy()) return;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      releaseWorker();
    }, IDLE_MS);
  }, [clearIdle, isBusy, releaseWorker]);

  const sendIfAlive = useCallback((m: ToWorker, transfer: Transferable[] = []) => {
    workerRef.current?.postMessage(m, transfer);
  }, []);

  /** Resolves once the model is ready (true) or failed to load (false). */
  const engineReady = useCallback(
    () =>
      engineRef.current.phase === "ready"
        ? Promise.resolve(true)
        : new Promise<boolean>((r) => readyWaiters.current.push(r)),
    [],
  );

  const spawn = useCallback(() => {
    const w = new Worker(new URL("../worker/asr.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = w;
    watchWorker(w, (message) => {
      if (workerRef.current === w) onWorkerCrash.current(message);
    });
    w.onmessage = async (ev: MessageEvent<FromWorker>) => {
      // A replaced worker may still have messages in flight.
      if (workerRef.current !== w) return;
      const m = ev.data;
      switch (m.type) {
        case "download":
          clearIdle();
          setEngineState({ phase: "downloading", loaded: m.loaded, total: m.total, fromCache: m.fromCache });
          break;
        case "compiling":
          clearIdle();
          setEngineState({ phase: "compiling" });
          break;
        case "ready":
          console.debug(`[harfiyen] encoder on ${m.provider}${m.gpu ? `, ${m.gpu}` : ""}`);
          setEngineState({ phase: "ready", provider: m.provider, gpu: m.gpu, fallbackReason: m.fallbackReason });
          settleReady(true);
          armIdle();
          break;
        case "meta":
          update(m.jobId, (j) => ({ ...j, duration: m.duration }));
          break;
        case "progress": {
          if (bufJobId.current === m.jobId) {
            peaksBuf.current.append(m.peaks);
            bandsBuf.current.append(m.bands);
            loudnessBuf.current.append(m.loudness);
          }
          const peaks = bufJobId.current === m.jobId ? peaksBuf.current.view() : null;
          const bands = bufJobId.current === m.jobId ? bandsBuf.current.view() : null;
          const loudness = bufJobId.current === m.jobId ? loudnessBuf.current.view() : null;
          update(m.jobId, (j) => ({
            ...j,
            decoded: m.decoded,
            words: m.committed.length ? j.words.concat(m.committed) : j.words,
            tentative: m.tentative,
            peaks: peaks ?? j.peaks,
            bands: bands ?? j.bands,
            loudness: loudness ?? j.loudness,
            speed: m.speed,
            ...(m.lang && { detectedLang: m.lang }),
          }));
          break;
        }
        case "done": {
          const t = m.timing;
          console.debug(
            `[harfiyen] ${m.decoded.toFixed(1)} s audio in ${m.elapsed.toFixed(2)} s; ` +
              `encoder ${(t.encoder / t.chunks).toFixed(1)} ms/chunk, search ${(t.search / t.chunks).toFixed(1)} ms/chunk, ${t.chunks} chunks`,
          );
          let peaks: Float32Array | null = null;
          let bands: Float32Array | null = null;
          let loudness: Float32Array | null = null;
          if (bufJobId.current === m.jobId) {
            const tailPeaks = (m as { peaks?: Float32Array }).peaks;
            if (tailPeaks?.length) peaksBuf.current.append(tailPeaks);
            bandsBuf.current.append(m.bands);
            loudnessBuf.current.append(m.loudness);
            peaks = peaksBuf.current.compactAndClear();
            bands = bandsBuf.current.compactAndClear();
            loudness = loudnessBuf.current.compactAndClear();
            bufJobId.current = null;
          }
          update(m.jobId, (j) => ({
            ...j,
            status: "done",
            decoded: j.range?.end ?? j.duration ?? m.decoded,
            words: j.words.concat(m.committed),
            tentative: [],
            elapsed: m.elapsed,
            peaks: peaks ?? j.peaks,
            bands: bands ?? j.bands,
            loudness: loudness ?? j.loudness,
            speed: m.decoded / m.elapsed,
            ...(m.lang && { detectedLang: m.lang }),
          }));
          armIdle();
          break;
        }
        case "cancelled": {
          let peaks: Float32Array | null = null;
          let bands: Float32Array | null = null;
          let loudness: Float32Array | null = null;
          if (bufJobId.current === m.jobId) {
            peaks = peaksBuf.current.compactAndClear();
            bands = bandsBuf.current.compactAndClear();
            loudness = loudnessBuf.current.compactAndClear();
            bufJobId.current = null;
          }
          update(m.jobId, (j) => ({
            ...j,
            status: "cancelled",
            tentative: [],
            peaks: peaks ?? j.peaks,
            bands: bands ?? j.bands,
            loudness: loudness ?? j.loudness,
          }));
          armIdle();
          break;
        }
        case "vocals-progress":
          setVocals({ phase: "download", loaded: m.loaded, total: m.total, fromCache: m.fromCache });
          break;
        case "vocals-ready":
          setVocals({ phase: "ready" });
          break;
        case "punct-progress":
          setPunct({ phase: m.phase, done: m.done, total: m.total });
          break;
        case "punctuated":
          setPunct({ phase: "idle" });
          punctWaiters.current.get(m.id)?.resolve(m.words);
          punctWaiters.current.delete(m.id);
          armIdle();
          break;
        case "align-progress":
          setAligning({ done: m.done, total: m.total });
          break;
        case "aligned":
          setAligning(null);
          alignWaiters.current.get(m.id)?.resolve(m.spans);
          alignWaiters.current.delete(m.id);
          armIdle();
          break;
        case "align-error":
          setAligning(null);
          alignWaiters.current.get(m.id)?.reject(new Error(m.message));
          alignWaiters.current.delete(m.id);
          armIdle();
          break;
        case "punct-error":
          setPunct({ phase: "error", message: m.message });
          punctWaiters.current.get(m.id)?.reject(new Error(m.message));
          punctWaiters.current.delete(m.id);
          armIdle();
          break;
        case "error": {
          if (m.code === "gpu") {
            onGpuFailure.current();
            break;
          }
          if (m.jobId === null) {
            setEngineState({ phase: "error", message: m.message });
            settleReady(false);
            armIdle();
            break;
          }
          const j = jobRef.current;
          if (m.code === "decode-unsupported" && j?.file && j.id === m.jobId) {
            // Let the browser's media stack decode the whole file instead.
            try {
              const pcm = await decodeWithAudioContext(j.file);
              if (workerRef.current !== w || jobRef.current?.id !== j.id || jobRef.current.status !== "running") break;
              w.postMessage(
                {
                  type: "transcribe-pcm",
                  jobId: j.id,
                  pcm,
                  sampleRate: 16000,
                  options: j.options,
                  startAt: j.startAt,
                  endAt: j.range?.end,
                } satisfies ToWorker,
                [pcm.buffer],
              );
              break;
            } catch {
              if (bufJobId.current === m.jobId) clearBuffers();
              update(m.jobId, (x) => ({
                ...x,
                status: "error",
                error: "Bu dosyanın sesi tarayıcıda çözülemedi. MP4, WebM, MP3, M4A veya WAV olarak kaydedip yeniden dene.",
              }));
              armIdle();
              break;
            }
          }
          if (bufJobId.current === m.jobId) clearBuffers();
          update(m.jobId, (x) => ({ ...x, status: "error", error: m.message }));
          armIdle();
          break;
        }
      }
    };
    return w;
  }, [clearIdle, armIdle, update, setEngineState, settleReady, clearBuffers]);

  const ensureWorker = useCallback(() => {
    clearIdle();
    return workerRef.current ?? spawn();
  }, [clearIdle, spawn]);

  const send = useCallback(
    (m: ToWorker, transfer: Transferable[] = []) => {
      ensureWorker().postMessage(m, transfer);
    },
    [ensureWorker],
  );

  // Release the worker and any live microphone on unmount (including StrictMode cleanup).
  useEffect(
    () => () => {
      liveTicket.current++;
      liveWaitingRef.current = false;
      void mic.current?.stop();
      mic.current = null;
      clearIdle();
      clearBuffers();
      settleReady(false);
      for (const w of punctWaiters.current.values()) w.reject(new Error("Yarıda kaldı"));
      punctWaiters.current.clear();
      for (const w of alignWaiters.current.values()) w.reject(new Error("Yarıda kaldı"));
      alignWaiters.current.clear();
      const w = workerRef.current;
      workerRef.current = null;
      if (w) {
        w.onmessage = null;
        unloadAndTerminate(w);
      }
    },
    [clearIdle, clearBuffers, settleReady],
  );

  /**
   * Replace the worker. The wasm runtime fixes its thread count when it
   * starts and GPU memory is only reliably freed with the worker, so a
   * provider change means a fresh worker (the model comes from the cache).
   */
  const restartWorker = useCallback(
    (p: ProviderChoice, reason?: string) => {
      clearIdle();
      const w = workerRef.current;
      workerRef.current = null;
      if (w) {
        w.onmessage = null;
        unloadAndTerminate(w);
      }
      workerProvider.current = p;
      cpuReason.current = reason;
      settleReady(false);
      for (const w of punctWaiters.current.values()) w.reject(new Error("Yarıda kaldı"));
      punctWaiters.current.clear();
      setPunct({ phase: "idle" });
      for (const w of alignWaiters.current.values()) w.reject(new Error("Yarıda kaldı"));
      alignWaiters.current.clear();
      setAligning(null);
      setVocals({ phase: "idle" });
      setEngineState({ phase: "idle" });
    },
    [clearIdle, settleReady, setEngineState],
  );

  const prepare = useCallback(() => {
    const e = engineRef.current;
    if (e.phase !== "idle" && e.phase !== "error") return;
    send({ type: "init", model: workerModel.current, provider: workerProvider.current, reason: cpuReason.current });
    if (e.phase === "error") setEngineState({ phase: "idle" });
  }, [send, setEngineState]);

  const cancelLiveWait = useCallback(() => {
    liveTicket.current++;
    liveWaitingRef.current = false;
    setLiveWaiting(false);
  }, []);

  /** Stop whatever runs now: a recording, or the wait for one. */
  const stopOthers = useCallback(() => {
    const prev = jobRef.current;
    if (prev?.status === "running") sendIfAlive({ type: "cancel", jobId: prev.id });
    // Opening a file while recording (or waiting to record) ends the recording.
    cancelLiveWait();
    void mic.current?.stop();
    mic.current = null;
  }, [sendIfAlive, cancelLiveWait]);

  /** Open a file to play, frame and trim; it is transcribed only on `transcribe`. */
  const open = useCallback(
    (file: File, options: DecodeOptions) => {
      stopOthers();
      clearBuffers();
      const j: Job = {
        id: nextId.current++,
        file,
        live: false,
        recording: false,
        model: workerModel.current,
        options,
        status: "idle",
        duration: null,
        decoded: 0,
        words: [],
        tentative: [],
        peaks: EMPTY_F32,
        bands: EMPTY_F32,
        loudness: EMPTY_F32,
        speed: 0,
        elapsed: null,
        error: null,
      };
      jobRef.current = j;
      setJob(j);
      armIdle();
    },
    [stopOthers, clearBuffers, armIdle],
  );

  /**
   * Transcribe the open file, or only `range` of it, with the chosen model.
   * The job stays the same (and so its project); what it had is replaced.
   * The waveform and aura start out silent up to the range, so they line up with the file.
   */
  const transcribe = useCallback(
    (options: DecodeOptions, range?: TimeRange) => {
      const prev = jobRef.current;
      if (!prev?.file || prev.live) return;
      stopOthers();
      prepare();
      const at = range?.start ?? 0;
      const bands = Math.floor(at * BAND_RATE);
      bufJobId.current = prev.id;
      peaksBuf.current.reset(Math.floor(at / PEAK_STEP));
      bandsBuf.current.reset(bands * 3);
      loudnessBuf.current.reset(bands);
      const j: Job = {
        ...prev,
        model: workerModel.current,
        imported: undefined,
        options,
        detectedLang: undefined,
        status: "running",
        decoded: at,
        words: [],
        tentative: [],
        peaks: peaksBuf.current.view(),
        bands: bandsBuf.current.view(),
        loudness: loudnessBuf.current.view(),
        speed: 0,
        elapsed: null,
        error: null,
        translation: undefined,
        speakers: undefined,
        startAt: at,
        range,
      };
      jobRef.current = j;
      setJob(j);
      send(transcribeMessage(j.id, prev.file, options, at, range?.end));
    },
    [prepare, send, stopOthers],
  );

  /**
   * Open a saved transcript as a finished job; `file` may come later (attach).
   * `stoppedAt`: the transcription was stopped there, it can be continued.
   */
  const load = useCallback(
    (
      p: Pick<
        Job,
        | "file"
        | "model"
        | "imported"
        | "options"
        | "duration"
        | "elapsed"
        | "words"
        | "peaks"
        | "bands"
        | "loudness"
        | "translation"
        | "speakers"
        | "detectedLang"
      > & { stoppedAt?: number | null },
    ) => {
      stopOthers();
      clearBuffers();
      const { stoppedAt, ...rest } = p;
      // Only a sane position counts (project files can be edited by hand).
      const stopped = typeof stoppedAt === "number" && stoppedAt >= 0;
      // Saved before it was transcribed: it still waits for "Yazıya dök".
      const waiting = !stopped && !p.words.length && !p.imported;
      const j: Job = {
        ...rest,
        id: nextId.current++,
        live: false,
        recording: false,
        status: stopped ? "cancelled" : waiting ? "idle" : "done",
        decoded: stopped ? stoppedAt : (p.duration ?? p.words.at(-1)?.end ?? 0),
        tentative: [],
        speed: p.duration && p.elapsed ? p.duration / p.elapsed : 0,
        error: null,
      };
      jobRef.current = j;
      setJob(j);
      armIdle();
      return j.id;
    },
    [stopOthers, clearBuffers, armIdle],
  );

  /** Give a loaded job its media. */
  const attach = useCallback(
    (file: File) => {
      const j = jobRef.current;
      if (j && j.status !== "running") update(j.id, (x) => ({ ...x, file }));
    },
    [update],
  );

  /** Update a text-to-speech job in place after re-synthesising its words. */
  const setSpoken = useCallback(
    (
      p: Pick<Job, "file" | "options" | "duration" | "elapsed" | "words" | "peaks" | "bands" | "loudness">,
    ) => {
      const j = jobRef.current;
      if (!j || j.status === "running") return;
      update(j.id, (x) => ({
        ...x,
        ...p,
        decoded: p.duration ?? 0,
        speed: p.duration && p.elapsed ? p.duration / p.elapsed : 0,
      }));
    },
    [update],
  );

  /** Real-time microphone meter (levels for the aura, peaks for the timeline). */
  const liveMeter = useRef<LiveMeter | null>(null);
  const liveLevels = useRef<AuraLevels | null>(null);

  /** Start transcribing the microphone. Rejects with a readable message. */
  const startLive = useCallback(
    async (options: DecodeOptions) => {
      const prev = jobRef.current;
      if (prev?.status === "running") sendIfAlive({ type: "cancel", jobId: prev.id });
      void mic.current?.stop();
      mic.current = null;
      prepare();
      // Open the microphone only once the model is ready: speech captured
      // before that would pile up unseen and arrive as one late burst.
      const ticket = ++liveTicket.current;
      if (engineRef.current.phase !== "ready") {
        liveWaitingRef.current = true;
        setLiveWaiting(true);
        const ok = await engineReady();
        if (ticket !== liveTicket.current) return;
        liveWaitingRef.current = false;
        setLiveWaiting(false);
        if (!ok) return; // The status bar shows why.
      }
      const id = nextId.current++;
      let meter: LiveMeter | null = null;
      let active = true;
      const m = await startMicrophone((pcm) => {
        if (!active) return;
        meter?.push(pcm);
        sendIfAlive({ type: "live-audio", jobId: id, pcm }, [pcm.buffer]);
      });
      // Cancelled, superseded, or unmounted while the permission prompt / worklet setup was pending.
      if (ticket !== liveTicket.current) {
        active = false;
        void m.stop();
        armIdle();
        return;
      }
      meter = new LiveMeter(m.sampleRate);
      liveMeter.current = meter;
      liveLevels.current = meter.levels;
      mic.current = m;
      bufJobId.current = id;
      peaksBuf.current.reset(0);
      bandsBuf.current.reset(0);
      loudnessBuf.current.reset(0);
      const j: Job = {
        id,
        file: null,
        live: true,
        recording: true,
        model: workerModel.current,
        options,
        status: "running",
        duration: null,
        decoded: 0,
        words: [],
        tentative: [],
        peaks: EMPTY_F32,
        bands: EMPTY_F32,
        loudness: EMPTY_F32,
        speed: 0,
        elapsed: null,
        error: null,
      };
      jobRef.current = j;
      setJob(j);
      send({ type: "live-start", jobId: id, sampleRate: m.sampleRate, options });
    },
    [prepare, send, sendIfAlive, engineReady, armIdle],
  );

  /** Stop the microphone; the recording becomes the job's file. */
  const stopLive = useCallback(async () => {
    cancelLiveWait();
    const j = jobRef.current;
    const m = mic.current;
    if (!j?.live || !m) return;
    mic.current = null;
    liveLevels.current = null;
    liveMeter.current = null;
    sendIfAlive({ type: "live-stop", jobId: j.id });
    update(j.id, (x) => ({ ...x, recording: false }));
    const file = await m.stop();
    update(j.id, (x) => ({ ...x, file, duration: x.duration ?? x.decoded }));
    armIdle();
  }, [sendIfAlive, update, cancelLiveWait, armIdle]);

  const cancel = useCallback(() => {
    cancelLiveWait();
    const j = jobRef.current;
    if (j?.live && j.recording) void stopLive();
    else if (j?.status === "running") sendIfAlive({ type: "cancel", jobId: j.id });
  }, [sendIfAlive, stopLive, cancelLiveWait]);

  const clear = useCallback(() => {
    cancel();
    clearBuffers();
    jobRef.current = null;
    setJob(null);
    armIdle();
  }, [cancel, clearBuffers, armIdle]);

  /** Punctuate and true-case plain words; resolves with one written word per input word. */
  const punctuate = useCallback(
    (words: string[]) =>
      new Promise<string[]>((resolve, reject) => {
        const id = nextPunctId.current++;
        punctWaiters.current.set(id, { resolve, reject });
        setPunct({ phase: "run", done: 0, total: 1 });
        send({ type: "punctuate", id, words });
      }),
    [send],
  );

  /** Whisper times known words in spans of a file (a pasted text); one result per span. `vocals`: in the separated vocals. */
  const alignAudio = useCallback(
    (file: File, lang: string, spans: AlignSpan[], vocals = false) =>
      new Promise<Aligned>((resolve, reject) => {
        const id = nextAlignId.current++;
        alignWaiters.current.set(id, { resolve, reject });
        setAligning({ done: 0, total: spans.length });
        prepare();
        send({ type: "align", id, file, lang, spans, vocals });
      }),
    [send, prepare],
  );

  /** Replace the transcript of a finished job (user edits). */
  const setWords = useCallback(
    (words: Word[]) => {
      const j = jobRef.current;
      if (j && j.status !== "running") update(j.id, (x) => ({ ...x, words }));
    },
    [update],
  );

  /** Set, edit or drop the translation of a job, if it is still open. */
  const setTranslation = useCallback(
    (jobId: number, translation: Translation | undefined) => {
      const j = jobRef.current;
      if (j && j.status !== "running") update(jobId, (x) => ({ ...x, translation }));
    },
    [update],
  );

  /** Set, edit or drop who speaks when, if the job is still open. */
  const setSpeakers = useCallback(
    (jobId: number, speakers: Speakers | undefined) => {
      const j = jobRef.current;
      if (j && j.status !== "running") update(jobId, (x) => ({ ...x, speakers }));
    },
    [update],
  );

  // WebGPU failed (loading or mid-file): go on with the CPU. A file starts
  // over there; a recording stops, since its audio so far went to the old worker.
  onGpuFailure.current = () => {
    const j = jobRef.current;
    const m = modelInfo(workerModel.current);
    if (m.gpuOnly) {
      // No CPU to fall back to: say so and leave the choice to the user.
      const message = `Ekran kartı hata verdi. ${m.name} işlemcide çalışmaz; Seda ile deneyebilirsin.`;
      restartWorker(workerProvider.current);
      setEngineState({ phase: "error", message });
      if (j?.status === "running") {
        clearBuffers();
        update(j.id, (x) => ({ ...x, status: "error", tentative: [], error: message }));
      }
      return;
    }
    restartWorker("wasm", GPU_FAILED);
    if (j?.status === "running" && j.live) {
      void stopLive();
      clearBuffers();
      update(j.id, (x) => ({
        ...x,
        status: "error",
        tentative: [],
        error: "Ekran kartı hata verdi, kayıt durduruldu. İşlemciyle yeniden kaydedebilirsin.",
      }));
    } else if (j?.status === "running" && j.file) {
      transcribe(j.options, j.range);
      return;
    }
  };

  // The worker could not load (a chunk gone after an update, say) or crashed: whatever waited on it
  // ends with an error instead of running forever. The next request starts a fresh worker.
  onWorkerCrash.current = (message) => {
    const j = jobRef.current;
    restartWorker(workerProvider.current);
    setEngineState({ phase: "error", message });
    if (j?.status === "running") {
      if (j.live) void stopLive();
      clearBuffers();
      update(j.id, (x) => ({ ...x, status: "error", tentative: [], error: message }));
    }
  };

  /** Choose where the model runs; loaded lazily on the next transcription. */
  const setProvider = useCallback(
    (p: ProviderChoice) => {
      writeStorage(PROVIDER_KEY, p);
      setProviderState(p);
      restartWorker(p);
    },
    [restartWorker],
  );

  /** Choose the speech model; loaded lazily on the next transcription. */
  const setModel = useCallback(
    (m: ModelId) => {
      writeStorage(MODEL_KEY, m);
      setModelState(m);
      workerModel.current = m;
      // Back to the user's provider choice: a CPU fallback was for the old model.
      restartWorker(provider);
    },
    [restartWorker, provider],
  );

  /**
   * Go on with a stopped job from where it stopped. The words so far stay;
   * the waveform and aura are cut back to that point, since the worker may
   * have read a little further than it wrote. The model that wrote the
   * job writes the rest, so the selected model switches back to it if needed.
   */
  const resume = useCallback(
    (trim?: TimeRange) => {
      const j = jobRef.current;
      if (!canResume(j)) return;
      // A project opened again has its range from the page (the trim), not from the job.
      const range = j.range ?? trim;
      if (workerModel.current !== j.model) setModel(j.model);
      prepare();
      const at = j.decoded;
      const bands = Math.floor(at * BAND_RATE);
      bufJobId.current = j.id;
      peaksBuf.current.initFrom(j.peaks.subarray(0, Math.floor(at / PEAK_STEP)));
      bandsBuf.current.initFrom(j.bands.subarray(0, bands * 3));
      loudnessBuf.current.initFrom(j.loudness.subarray(0, bands));
      update(j.id, (x) => ({
        ...x,
        status: "running",
        startAt: at,
        range,
        error: null,
        tentative: [],
        speed: 0,
        elapsed: null,
        peaks: peaksBuf.current.view(),
        bands: bandsBuf.current.view(),
        loudness: loudnessBuf.current.view(),
      }));
      send(transcribeMessage(j.id, j.file, j.options, at, range?.end));
    },
    [prepare, send, update, setModel],
  );

  return {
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
    startLive,
    stopLive,
    cancel,
    resume,
    clear,
    setWords,
    setTranslation,
    setSpeakers,
    liveLevels,
    liveMeter,
    punctuate,
    punct,
    alignAudio,
    aligning,
    vocals,
  };
}

export { MicError };
