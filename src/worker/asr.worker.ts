/// <reference lib="webworker" />
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import {
  downmix,
  Engine,
  Resampler,
  type DecodeOptions,
  type EncoderProvider,
  type ModelConfig,
} from "../engine";
import type { SpeechEngine, SpeechStream } from "../engine/stream";
import { modelFileUrl, modelInfo, packFileUrl, PUNCT_PACK, VOCALS_PACK, type ModelId, type ModelInfo } from "../models";
import { Formatter, type FormatterConfig } from "../punct/formatter";
import type { WordPieceVocab } from "../punct/wordpiece";
import { createBatchFetcher, fetchAll, fetchManifest, fetchOne } from "./modelStore";
import { pcmFloat, readPcm, readVocals } from "./pcm";
import { OnlineFbank } from "../engine/fbank";
import { BandTracker } from "../render/aura";
import { WhisperEngine, type WhisperConfig } from "../whisper";
import { DuyuEngine, type DuyuConfig } from "../duyu";
import { VocalModel, type VocalSeparator, type VocalsConfig } from "../separate/vocals";
import { PEAK_STEP, type AlignSpan, type ErrorCode, type FromWorker, type ProviderChoice, type ToWorker } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

/** Approximate; the real size is settled once the download finishes. */
const ORT_WASM_SIZE = 26_800_000;
const PROGRESS_INTERVAL_MS = 150;

const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

class JobError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

let enginePromise: Promise<SpeechEngine> | null = null;
/** Set by `init`; a worker serves one model and provider for its whole life. */
let modelChoice: ModelId = "seda";
let providerChoice: ProviderChoice = "auto";
let cpuReason: string | null = null;
let runtimeReady = false;
let usedWebGpu = false;
const activeJobs = new Set<number>();
const cancelled = new Set<number>();

interface ProviderPick {
  provider: EncoderProvider;
  gpu: string | null;
  reason: string | null;
  /** 16-bit float shaders, which fp16 models need. */
  f16: boolean;
}

async function pickProvider(choice: ProviderChoice): Promise<ProviderPick> {
  if (choice === "wasm") return { provider: "wasm", gpu: null, reason: null, f16: false };
  if (!("gpu" in navigator) || !navigator.gpu) {
    return { provider: "wasm", gpu: null, reason: "Bu tarayıcı WebGPU desteklemiyor.", f16: false };
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return { provider: "wasm", gpu: null, reason: "WebGPU açık ama uygun bir GPU bulunamadı.", f16: false };
  const info = adapter.info;
  const gpu = [info?.vendor, info?.architecture || info?.description].filter(Boolean).join(" ") || "GPU";
  return { provider: "webgpu", gpu, reason: null, f16: adapter.features.has("shader-f16") };
}

/**
 * Threads for the wasm runtime. Fixed once the runtime starts, so a worker
 * picks it from its provider and switching provider means a new worker.
 */
function wasmThreads(provider: EncoderProvider, searchOnCpu: boolean) {
  // On the GPU only the small models run here; per-call work is too tiny for
  // extra threads to pay off, except in Seda's search (the LM, eight paths in
  // files), which takes most of the time and runs 2.5x faster with four. On
  // the CPU the encoder needs them.
  if (!self.crossOriginIsolated || (provider === "webgpu" && !searchOnCpu)) return 1;
  return Math.max(1, Math.min(4, Math.ceil((navigator.hardwareConcurrency || 2) / 2)));
}

async function readConfig<T>(m: ModelInfo): Promise<T> {
  const { data } = await fetchManifest<T>(modelFileUrl(m, "model.json"));
  if (!data) throw new JobError("model", "model.json bulunamadı. Önce `npm run models` çalıştırılmalı.");
  return data;
}

/** Model files plus the wasm runtime, fetched one at a time with combined progress. */
function makeBatch(m: ModelInfo, names: string[], sizes: Record<string, number>) {
  const reqs = [
    ...names.map((n) => ({ url: modelFileUrl(m, n), size: sizes[n] })),
    { url: ortWasmUrl, size: ORT_WASM_SIZE, approx: true },
  ];
  return {
    batch: createBatchFetcher(reqs, (loaded, total, fromCache) => post({ type: "download", loaded, total, fromCache })),
    wasmIdx: names.length,
    indexOf: (n: string) => names.indexOf(n),
  };
}

/**
 * Start the wasm runtime. Must happen once, before the first session.
 * searchOnCpu: the model's search runs here even on the GPU (Seda).
 */
function setupRuntime(wasm: Uint8Array, provider: EncoderProvider, searchOnCpu = false) {
  if (runtimeReady) return;
  runtimeReady = true;
  ort.env.wasm.wasmBinary = wasm.buffer as ArrayBuffer;
  // wasm threads load this script. Without it they load the bundle ORT is
  // built into, i.e. this worker in production, and never start. The dev
  // server already serves ORT as its own module.
  if (import.meta.env.PROD) ort.env.wasm.wasmPaths = { mjs: new URL(ortMjsUrl, self.location.href) };
  ort.env.wasm.numThreads = wasmThreads(provider, searchOnCpu);
  ort.env.logLevel = "error";
}

/** Initialise the CPU WASM runtime alone (e.g. for punctuation without loading a speech model). */
async function ensureCpuRuntime() {
  if (runtimeReady) return;
  setupRuntime(await fetchOne({ url: ortWasmUrl, size: ORT_WASM_SIZE, approx: true }), "wasm", true);
}

/** Drop the 27 MB raw WASM ArrayBuffer reference once ORT has instantiated its runtime. */
function dropWasmBinary() {
  ort.env.wasm.wasmBinary = undefined;
}

/**
 * Create the sessions. A failure on the GPU is a driver or memory problem:
 * the wasm runtime is already set up for the GPU (one thread), so the page
 * restarts the worker on the CPU instead of falling back in place.
 */
async function createOnProvider<T>(pick: ProviderPick, create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (e) {
    if (pick.provider !== "webgpu") throw e;
    console.warn("WebGPU session failed", e);
    throw new JobError("gpu", "WebGPU oturumu açılamadı.");
  }
}

async function loadSeda(m: ModelInfo, pick: ProviderPick): Promise<SpeechEngine> {
  const config = await readConfig<ModelConfig>(m);
  const hasFinal = m.files.includes("encoder.final.webgpu.onnx") && !!config.final;
  // Defer streaming encoder when a final encoder exists: files never use the streaming one.
  const eagerNames = hasFinal ? m.files.filter((n) => n !== "encoder.webgpu.onnx") : m.files;
  const { batch, wasmIdx, indexOf } = makeBatch(m, eagerNames, config.files);
  setupRuntime(await batch.get(wasmIdx), pick.provider, true);
  const fetchNamed = (name: string) => {
    const idx = indexOf(name);
    return idx >= 0 ? () => batch.get(idx) : undefined;
  };
  const tokensBytes = await batch.get(indexOf("tokens.txt"));
  const lodrIdx = indexOf("lodr.bin");
  const lodrBytes = lodrIdx >= 0 ? await batch.get(lodrIdx) : undefined;
  const lodr = lodrBytes
    ? lodrBytes.byteOffset === 0 && lodrBytes.byteLength === lodrBytes.buffer.byteLength
      ? (lodrBytes.buffer as ArrayBuffer)
      : (lodrBytes.buffer.slice(lodrBytes.byteOffset, lodrBytes.byteOffset + lodrBytes.byteLength) as ArrayBuffer)
    : undefined;
  const lazyStreaming = () =>
    fetchOne({ url: modelFileUrl(m, "encoder.webgpu.onnx"), size: config.files["encoder.webgpu.onnx"] });
  const files = {
    config,
    encoder: hasFinal ? lazyStreaming : fetchNamed("encoder.webgpu.onnx")!,
    decoder: (fetchNamed("decoder.onnx") ?? fetchNamed("decoder.int8.onnx"))!,
    joiner: fetchNamed("joiner.int8.onnx")!,
    lm: fetchNamed("rnnlm.int8.onnx"),
    lodr,
    tokens: new TextDecoder().decode(tokensBytes),
    final: fetchNamed("encoder.final.webgpu.onnx"),
    vad: fetchNamed("silero_vad.onnx"),
  };
  post({ type: "compiling" });
  if (pick.provider === "webgpu") usedWebGpu = true;
  const engine = await createOnProvider(pick, () => Engine.create(ort, files, pick.provider));
  batch.finish();
  dropWasmBinary();
  return engine;
}

async function loadWhisper(m: ModelInfo, pick: ProviderPick): Promise<SpeechEngine> {
  // Checked before the large download: Whisper does not run on the CPU here.
  if (pick.provider !== "webgpu") {
    throw new JobError(
      "model",
      pick.reason ? `${m.name} ekran kartı gerektirir. ${pick.reason}` : `${m.name} işlemcide (WASM) çalışmaz, ekran kartı gerekir.`,
    );
  }
  if (m.needsF16 && !pick.f16) throw new JobError("model", `Bu ekran kartı ${m.name} için gereken 16 bit hesaplamayı (shader-f16) desteklemiyor.`);
  const config = await readConfig<WhisperConfig>(m);
  const { batch, wasmIdx } = makeBatch(m, m.files, config.files);
  // Load runtime + small vocab first, then stream each heavy ONNX file directly into session creation.
  setupRuntime(await batch.get(wasmIdx), pick.provider);
  const vocab = JSON.parse(new TextDecoder().decode(await batch.get(2)));
  const files = {
    config,
    encoder: async () => {
      const bytes = await batch.get(0);
      post({ type: "compiling" });
      return bytes;
    },
    decoder: () => batch.get(1),
    vocab,
    vad: () => batch.get(3),
  };
  usedWebGpu = true;
  const engine = await createOnProvider(pick, () => WhisperEngine.create(ort, files, pick.provider));
  batch.finish();
  dropWasmBinary();
  return engine;
}

async function loadDuyu(m: ModelInfo): Promise<SpeechEngine> {
  const config = await readConfig<DuyuConfig>(m);
  const { batch, wasmIdx } = makeBatch(m, m.files, config.files);
  setupRuntime(await batch.get(wasmIdx), "wasm");
  const fbank = await batch.get(4);
  const pieces: string[] = JSON.parse(new TextDecoder().decode(await batch.get(5)));
  post({ type: "compiling" });
  const engine = await DuyuEngine.create(ort, {
    config,
    pre: () => batch.get(0),
    pass: () => batch.get(1),
    post: () => batch.get(2),
    decoder: () => batch.get(3),
    fbank,
    pieces,
  });
  batch.finish();
  dropWasmBinary();
  return engine;
}

/** CPU-only models skip the GPU check: the CPU is not a fallback for them. */
const CPU_PICK: ProviderPick = { provider: "wasm", gpu: null, reason: null, f16: false };

async function loadEngine(model: ModelId, choice: ProviderChoice): Promise<SpeechEngine> {
  const m = modelInfo(model);
  const pick = m.cpuOnly ? CPU_PICK : await pickProvider(choice);
  const engine = await (m.engine === "whisper"
    ? loadWhisper(m, pick)
    : m.engine === "duyu"
      ? loadDuyu(m)
      : loadSeda(m, pick));
  post({
    type: "ready",
    provider: engine.provider === "webgpu" ? "webgpu" : "wasm",
    gpu: pick.gpu,
    fallbackReason: m.cpuOnly ? null : (pick.reason ?? cpuReason),
  });
  return engine;
}

function getEngine() {
  if (!enginePromise) {
    enginePromise = loadEngine(modelChoice, providerChoice).catch((e) => {
      enginePromise = null;
      throw e;
    });
  }
  return enginePromise;
}

const AUX_IDLE_MS = 15_000;
let punctPromise: Promise<Formatter> | null = null;
let punctIdleTimer: ReturnType<typeof setTimeout> | null = null;

function touchPunct() {
  if (punctIdleTimer !== null) clearTimeout(punctIdleTimer);
  punctIdleTimer = setTimeout(() => {
    punctIdleTimer = null;
    queue = queue.then(async () => {
      const p = punctPromise;
      if (!p) return;
      punctPromise = null;
      await p.then((f) => f.release()).catch(() => {});
    });
  }, AUX_IDLE_MS);
}

/** The formatter is loaded on first use (≈30 MB, cached like the rest) and released after idle. */
function getPunctuator(id: number): Promise<Formatter> {
  if (punctIdleTimer !== null) {
    clearTimeout(punctIdleTimer);
    punctIdleTimer = null;
  }
  punctPromise ??= (async () => {
    const { data: cfg } = await fetchManifest<FormatterConfig>(packFileUrl(PUNCT_PACK, PUNCT_PACK.manifest));
    if (!cfg) throw new Error("Noktalama modeli bulunamadı. `npm run models` çalıştırılmalı.");
    const [model, vocab] = await fetchAll(
      PUNCT_PACK.files.map((f) => ({ url: packFileUrl(PUNCT_PACK, f), size: cfg.files[f] })),
      (done, total) => post({ type: "punct-progress", id, phase: "download", done, total }),
    );
    // Uses the shared wasm runtime without eagerly loading a speech model.
    await ensureCpuRuntime();
    const pieces: WordPieceVocab = JSON.parse(new TextDecoder().decode(vocab));
    const formatter = await Formatter.create(ort, model, pieces, cfg);
    dropWasmBinary();
    return formatter;
  })().catch((e) => {
    punctPromise = null;
    throw e;
  });
  return punctPromise;
}

async function punctuate(id: number, words: string[]) {
  try {
    const p = await getPunctuator(id);
    const written = await p.run(words, (done, total) => post({ type: "punct-progress", id, phase: "run", done, total }));
    post({ type: "punctuated", id, words: written });
  } catch (e) {
    post({ type: "punct-error", id, message: e instanceof Error ? e.message : String(e) });
  } finally {
    if (punctPromise) touchPunct();
  }
}

let vocalsPromise: Promise<VocalModel> | null = null;
let vocalsIdleTimer: ReturnType<typeof setTimeout> | null = null;

function touchVocals() {
  if (vocalsIdleTimer !== null) clearTimeout(vocalsIdleTimer);
  vocalsIdleTimer = setTimeout(() => {
    vocalsIdleTimer = null;
    queue = queue.then(async () => {
      const p = vocalsPromise;
      if (!p) return;
      vocalsPromise = null;
      await p.then((m) => m.release()).catch(() => {});
    });
  }, AUX_IDLE_MS);
}

/** The vocal separation model (≈443 MB, cached like the rest), loaded on demand and released after idle. */
function getVocals(): Promise<VocalModel> {
  if (vocalsIdleTimer !== null) {
    clearTimeout(vocalsIdleTimer);
    vocalsIdleTimer = null;
  }
  vocalsPromise ??= (async () => {
    // Shares the runtime the recognizer set up; only Whisper on the GPU hears songs.
    const engine = await getEngine();
    if (!(engine instanceof WhisperEngine) || engine.provider !== "webgpu") {
      throw new JobError("model", "Vokal ayırma yalnızca Whisper ile, ekran kartında çalışır.");
    }
    const { data: cfg } = await fetchManifest<VocalsConfig>(packFileUrl(VOCALS_PACK, VOCALS_PACK.manifest));
    if (!cfg) throw new JobError("model", "Vokal ayırma modeli bulunamadı. `npm run models -- --vocals-only` çalıştırılmalı.");
    const [bytes] = await fetchAll(
      VOCALS_PACK.files.map((f) => ({ url: packFileUrl(VOCALS_PACK, f), size: cfg.files[f] })),
      (loaded, total, fromCache) => post({ type: "vocals-progress", loaded, total, fromCache }),
    );
    try {
      usedWebGpu = true;
      const model = await VocalModel.create(ort, bytes, cfg, "webgpu");
      post({ type: "vocals-ready" });
      return model;
    } catch (e) {
      console.warn("vocal separation session failed", e);
      throw new JobError("model", "Vokal ayırma modeli ekran kartında açılamadı.");
    }
  })().catch((e) => {
    // The job or alignment that asked reports it.
    vocalsPromise = null;
    throw e;
  });
  return vocalsPromise;
}

/** Feeds 16 kHz audio through the recognizer and reports progress. */
class Job {
  private rec: SpeechStream;
  private resampler: Resampler | null = null;
  private peaks: number[] = [];
  /** Band levels and loudness of what the recognizer hears. */
  private bands = new BandTracker();
  private peakAcc = 0;
  private peakCount = 0;
  private lastPost = 0;
  private started = performance.now();

  private onGpu: boolean;
  /** Music mode with vocal separation: the band is taken out before the recognizer hears it. */
  private vocals: VocalSeparator | null;
  /** To the separator's rate, per channel; null when the file already has it. */
  private toSep: Resampler[] | null = null;
  /**
   * The mix at 16 kHz, for the waveform and the band levels (the aura, kinetic
   * typography): from the separated vocals they would follow only the singer,
   * not the drums and the bass.
   */
  private mix: Resampler | null = null;
  private mixFbank: OnlineFbank | null = null;
  /** The mix's band levels; the loudness ("Sesle vurgula" picks words by it) stays the singer's. */
  private mixBands: BandTracker | null = null;

  /**
   * offset: seconds of the file before this job's audio (a continued job); times are reported from the file's start.
   * live: the microphone.
   */
  constructor(
    readonly id: number,
    engine: SpeechEngine,
    options: DecodeOptions,
    readonly offset = 0,
    live = false,
    vocals: VocalSeparator | null = null,
  ) {
    this.vocals = vocals;
    this.onGpu = engine.provider === "webgpu";
    this.rec = engine.createRecognizer(options, live);
    this.rec.onFeature = (f) => this.bands.push(f);
    if (vocals) {
      this.mixFbank = new OnlineFbank(80);
      this.mixBands = new BandTracker();
    }
  }

  setSampleRate(rate: number) {
    if (!this.vocals) {
      this.resampler = new Resampler(rate, 16000);
      return;
    }
    const sepRate = this.vocals.config.sampleRate;
    this.resampler = new Resampler(sepRate, 16000);
    this.toSep = rate === sepRate ? null : [new Resampler(rate, sepRate), new Resampler(rate, sepRate)];
    this.mix = new Resampler(rate, 16000);
  }

  /** Decoded channels at the file's rate. */
  async pushChannels(channels: Float32Array[]) {
    if (!this.vocals) return this.push(downmix(channels));
    this.trackMix(this.mix!.process(downmix(channels)));
    const stereo = channels.length > 1 ? channels.slice(0, 2) : [channels[0], channels[0]];
    const atRate = this.toSep ? stereo.map((c, i) => this.toSep![i].process(c)) : stereo;
    await this.push(await this.vocals.push(atRate), false, false);
  }

  /** The separator's last segments, once the input has ended. */
  async endVocals() {
    if (!this.vocals) return;
    if (this.toSep) await this.push(await this.vocals.push(this.toSep.map((r) => r.process(new Float32Array(0), true))), false, false);
    this.trackMix(this.mix!.process(new Float32Array(0), true), true);
    await this.push(await this.vocals.finish(), false, false);
    console.debug(`[harfiyen] vocals separated in ${this.vocals.elapsed.toFixed(1)} s`);
  }

  get isCancelled() {
    return cancelled.has(this.id);
  }

  async push(samples: Float32Array, last = false, peaks = !this.vocals) {
    const pcm = this.resampler!.process(samples, last);
    if (peaks) this.trackPeaks(pcm);
    this.rec.acceptWaveform(pcm);
    if (last) this.rec.inputFinished();
    while (this.rec.isReady()) {
      if (this.isCancelled) return;
      try {
        await this.rec.decodeChunk();
      } catch (e) {
        // On the GPU this is a driver or device failure (lost device, out of
        // memory); the page can retry on the CPU.
        if (!this.onGpu) throw e;
        console.warn("WebGPU decode failed", e);
        throw new JobError("gpu", "Ekran kartı (WebGPU) yazıya dökme sırasında hata verdi.");
      }
      this.maybePost();
    }
  }

  /** Words with times from the file's start. */
  private committed() {
    const words = this.rec.takeCommitted();
    if (this.offset) for (const w of words) Object.assign(w, { start: w.start + this.offset, end: w.end + this.offset });
    return words;
  }

  private tentative() {
    const words = this.rec.tentative();
    return this.offset ? words.map((w) => ({ ...w, start: w.start + this.offset, end: w.end + this.offset })) : words;
  }

  finish() {
    this.rec.flush();
    // Flush any residual peaks gathered since the last throttled progress tick.
    if (this.peaks.length) this.maybePost(true);
    const elapsed = (performance.now() - this.started) / 1000;
    const bands = this.takeBands();
    const loudness = this.takeLoudness();
    post(
      {
        type: "done",
        jobId: this.id,
        committed: this.committed(),
        decoded: this.offset + this.rec.decodedSeconds,
        elapsed,
        bands,
        loudness,
        timing: this.rec.timing,
        lang: this.rec.language ?? undefined,
      },
      [bands.buffer, loudness.buffer],
    );
  }

  release() {
    this.vocals?.release();
  }

  private takeBands() {
    if (!this.mixBands) return this.bands.take();
    this.bands.take(); // The vocals' own levels: not shown.
    return this.mixBands.take();
  }

  private takeLoudness() {
    this.mixBands?.takeLoudness();
    return this.bands.takeLoudness();
  }

  /** The mix, in vocals mode: its peaks and band levels. */
  private trackMix(pcm: Float32Array, last = false) {
    this.trackPeaks(pcm);
    const fb = this.mixFbank!;
    fb.acceptWaveform(pcm);
    if (last) fb.inputFinished();
    fb.compute((f) => this.mixBands!.push(f));
  }

  private trackPeaks(pcm: Float32Array) {
    const step = 16000 * PEAK_STEP;
    for (let i = 0; i < pcm.length; i++) {
      const a = Math.abs(pcm[i]);
      if (a > this.peakAcc) this.peakAcc = a;
      if (++this.peakCount === step) {
        this.peaks.push(this.peakAcc);
        this.peakAcc = 0;
        this.peakCount = 0;
      }
    }
  }

  private maybePost(force = false) {
    const now = performance.now();
    if (!force && now - this.lastPost < PROGRESS_INTERVAL_MS) return;
    this.lastPost = now;
    const peaks = Float32Array.from(this.peaks);
    this.peaks = [];
    const bands = this.takeBands();
    const loudness = this.takeLoudness();
    const decoded = this.rec.decodedSeconds;
    post(
      {
        type: "progress",
        jobId: this.id,
        decoded: this.offset + decoded,
        committed: this.committed(),
        tentative: this.tentative(),
        peaks,
        bands,
        loudness,
        speed: decoded / ((now - this.started) / 1000),
        lang: this.rec.language ?? undefined,
      },
      [peaks.buffer, bands.buffer, loudness.buffer],
    );
  }
}

async function transcribeFile(job: Job, file: File, endAt?: number) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    let track;
    try {
      track = await input.getPrimaryAudioTrack();
    } catch {
      throw new JobError("decode-unsupported", "Dosya biçimi tanınmadı.");
    }
    if (!track) throw new JobError("no-audio", "Bu dosyada ses kanalı yok.");
    if (!(await track.canDecode())) throw new JobError("decode-unsupported", `Sesin kodlaması (${track.codec ?? "bilinmiyor"}) bu tarayıcıda çözülemiyor.`);

    post({ type: "meta", jobId: job.id, duration: await track.computeDuration() });
    job.setSampleRate(track.sampleRate);

    const sink = new AudioSampleSink(track);
    const from = job.offset;
    for await (const sample of sink.samples(from || undefined, endAt)) {
      if (job.isCancelled) {
        sample.close();
        break;
      }
      // A range starts and ends exactly where asked: the first sample may begin before it, the last end after it.
      const frames = sample.numberOfFrames;
      const skip = Math.max(0, Math.min(frames, Math.round((from - sample.timestamp) * sample.sampleRate)));
      const stop =
        endAt === undefined ? frames : Math.max(skip, Math.min(frames, Math.round((endAt - sample.timestamp) * sample.sampleRate)));
      const channels: Float32Array[] = [];
      for (let ch = 0; ch < sample.numberOfChannels; ch++) {
        const buf = new Float32Array(frames);
        sample.copyTo(buf, { planeIndex: ch, format: "f32-planar" });
        channels.push(skip || stop < frames ? buf.subarray(skip, stop) : buf);
      }
      sample.close();
      if (skip < stop) await job.pushChannels(channels);
    }
  } finally {
    input.dispose();
  }
}

/** A pasted text: Whisper times its known words span by span; `vocals`: in the separated vocals. */
async function alignAudio(id: number, file: File, lang: string, spans: AlignSpan[], vocals = false) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const engine = await getEngine();
    if (!(engine instanceof WhisperEngine)) {
      throw new Error("Sesle ince ayar yalnızca Whisper ile çalışır; model olarak Whisper'ı seç.");
    }
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error("Bu dosyada ses kanalı yok.");
    const sink = new AudioSampleSink(track);
    const out: ({ start: number; end: number }[] | null)[] = [];
    post({ type: "align-progress", id, done: 0, total: spans.length });
    for (const [n, s] of spans.entries()) {
      const sep = vocals ? (await getVocals()).separator() : null;
      let pcm: Float32Array;
      try {
        pcm = sep
          ? await readVocals(sink, track.sampleRate, s.start, s.end, sep)
          : await readPcm(sink, track.sampleRate, s.start, s.end);
      } finally {
        sep?.release();
      }
      out.push(await engine.alignText(pcm, s.start, s.words, lang, s.lineStarts));
      post({ type: "align-progress", id, done: n + 1, total: spans.length });
    }
    post({ type: "aligned", id, spans: out });
  } catch (e) {
    post({ type: "align-error", id, message: String((e as Error)?.message ?? e) });
  } finally {
    input.dispose();
    if (vocals && vocalsPromise) touchVocals();
  }
}

async function transcribePcm(job: Job, pcm: Float32Array | Int16Array, sampleRate: number, endAt?: number) {
  post({ type: "meta", jobId: job.id, duration: pcm.length / sampleRate });
  job.setSampleRate(sampleRate);
  const step = sampleRate * 2;
  const end = endAt === undefined ? pcm.length : Math.min(pcm.length, Math.round(endAt * sampleRate));
  for (let i = Math.round(job.offset * sampleRate); i < end && !job.isCancelled; i += step) {
    await job.pushChannels([pcmFloat(pcm, i, Math.min(end, i + step))]);
  }
}

/** Microphone chunks queued until the recognizer takes them. */
class LiveSource {
  private chunks: Float32Array[] = [];
  private wake: (() => void) | null = null;
  private stopped = false;

  push(pcm: Float32Array) {
    this.chunks.push(pcm);
    this.wake?.();
  }

  stop() {
    this.stopped = true;
    this.wake?.();
  }

  hasChunk() {
    return this.chunks.length > 0;
  }

  /** Next chunk, or null once stopped and drained. */
  async next(): Promise<Float32Array | null> {
    while (!this.chunks.length && !this.stopped) {
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
    return this.chunks.shift() ?? null;
  }
}

const live = new Map<number, LiveSource>();

async function transcribeLive(job: Job, source: LiveSource, sampleRate: number) {
  job.setSampleRate(sampleRate);
  for (;;) {
    const pcm = await source.next();
    if (!pcm || job.isCancelled) break;
    // Merge whatever piled up meanwhile, so a slow moment never builds a backlog.
    let merged = pcm;
    const more: Float32Array[] = [];
    for (let c = await peek(source); c; c = await peek(source)) more.push(c);
    if (more.length) {
      merged = new Float32Array(pcm.length + more.reduce((a, c) => a + c.length, 0));
      merged.set(pcm);
      let off = pcm.length;
      for (const c of more) {
        merged.set(c, off);
        off += c.length;
      }
    }
    await job.push(merged);
  }
}

/** Take a chunk only if one is already waiting. */
async function peek(source: LiveSource): Promise<Float32Array | null> {
  return source.hasChunk() ? source.next() : null;
}

async function runJob(jobId: number, options: DecodeOptions, feed: (job: Job) => Promise<void>, startAt = 0, live = false) {
  let job: Job | null = null;
  const usedVocals = !!(options.music && options.vocals && !live);
  try {
    const engine = await getEngine();
    const vocals = usedVocals ? (await getVocals()).separator() : null;
    job = new Job(jobId, engine, options, startAt, live, vocals);
    await feed(job);
    if (!job.isCancelled) await job.endVocals();
    if (job.isCancelled) {
      post({ type: "cancelled", jobId });
      return;
    }
    await job.push(new Float32Array(0), true);
    job.finish();
  } catch (e) {
    const code = e instanceof JobError ? e.code : "runtime";
    post({ type: "error", jobId, code, message: e instanceof Error ? e.message : String(e) });
  } finally {
    job?.release();
    activeJobs.delete(jobId);
    cancelled.delete(jobId);
    if (usedVocals && vocalsPromise) touchVocals();
  }
}

async function unloadAll() {
  if (punctIdleTimer !== null) {
    clearTimeout(punctIdleTimer);
    punctIdleTimer = null;
  }
  if (vocalsIdleTimer !== null) {
    clearTimeout(vocalsIdleTimer);
    vocalsIdleTimer = null;
  }
  const p = punctPromise;
  punctPromise = null;
  if (p) await p.then((f) => f.release()).catch(() => {});
  const v = vocalsPromise;
  vocalsPromise = null;
  if (v) await v.then((m) => m.release()).catch(() => {});
  const e = enginePromise;
  enginePromise = null;
  if (e) await e.then((eng) => eng.release?.()).catch(() => {});
  if (usedWebGpu) {
    usedWebGpu = false;
    try {
      const dev = await (ort.env.webgpu.device as unknown as Promise<GPUDevice> | GPUDevice | undefined);
      dev?.destroy?.();
    } catch {
      // Device already lost or never created.
    }
  }
  post({ type: "unloaded" });
}

// Jobs run one at a time: the GPU session is shared.
let queue = Promise.resolve();

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "init":
      modelChoice = m.model;
      providerChoice = m.provider;
      cpuReason = m.reason ?? null;
      getEngine().catch((e) =>
        post({ type: "error", jobId: null, code: e instanceof JobError ? e.code : "model", message: String(e?.message ?? e) }),
      );
      break;
    case "transcribe":
      activeJobs.add(m.jobId);
      queue = queue.then(() => runJob(m.jobId, m.options, (job) => transcribeFile(job, m.file, m.endAt), m.startAt));
      break;
    case "transcribe-pcm":
      activeJobs.add(m.jobId);
      queue = queue.then(() =>
        runJob(m.jobId, m.options, (job) => transcribePcm(job, m.pcm, m.sampleRate, m.endAt), m.startAt),
      );
      break;
    case "live-start": {
      const source = new LiveSource();
      live.set(m.jobId, source);
      activeJobs.add(m.jobId);
      queue = queue.then(() =>
        runJob(m.jobId, m.options, (job) => transcribeLive(job, source, m.sampleRate), 0, true).finally(() =>
          live.delete(m.jobId),
        ),
      );
      break;
    }
    case "live-audio":
      live.get(m.jobId)?.push(m.pcm);
      break;
    case "live-stop":
      live.get(m.jobId)?.stop();
      break;
    case "cancel":
      if (activeJobs.has(m.jobId)) cancelled.add(m.jobId);
      live.get(m.jobId)?.stop();
      break;
    case "punctuate":
      // Queued after transcription jobs: both use the same wasm runtime.
      queue = queue.then(() => punctuate(m.id, m.words));
      break;
    case "align":
      // Queued after transcription jobs: the same model does both.
      queue = queue.then(() => alignAudio(m.id, m.file, m.lang, m.spans, m.vocals));
      break;
    case "unload":
      for (const id of activeJobs) cancelled.add(id);
      for (const src of live.values()) src.stop();
      queue = queue.then(() => unloadAll());
      break;
  }
};
