/// <reference lib="webworker" />
// Who speaks when (src/diarize), on the CPU: the audio is read and turned into fbank frames
// as it is decoded, then each window of speech gets a voice print.

import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { diarizeStream, SpeakerEmbedder } from "../diarize";
import type { Word } from "../engine";
import type { Ort } from "../engine/models";
import { packFileUrl, SPEAKER_PACK } from "../models";
import { createBatchFetcher, fetchManifest } from "./modelStore";
import { pcmChunks, pcmFloat, type Pcm16 } from "./pcm";

declare const self: DedicatedWorkerGlobalScope;

/**
 * `file` or its whole audio as `pcm` (16 kHz mono): already decoded by the waveform worker
 * (16-bit), or by the page for a file the worker cannot decode.
 * The audio of start..end is read; word times are the file's.
 */
export type ToSpeakers =
  | {
      type: "diarize";
      jobId: number;
      file?: File;
      pcm?: Float32Array | Pcm16;
      start: number;
      end: number;
      words: Word[];
      speakers?: number;
    }
  | { type: "cancel"; jobId: number }
  | { type: "unload" };

export type FromSpeakers =
  | { type: "download"; jobId: number; loaded: number; total: number }
  | { type: "progress"; jobId: number; phase: "read" | "compare"; done: number }
  /** A speaker per word, 0, 1, ... in the order they first speak. */
  | { type: "done"; jobId: number; labels: number[]; elapsed: number }
  | { type: "cancelled"; jobId: number }
  | { type: "error"; jobId: number; message: string; undecodable?: boolean }
  | { type: "unloaded" };

/** Approximate; the real size is settled once the download finishes. */
const ORT_WASM_SIZE = 26_800_000;

const post = (m: FromSpeakers) => self.postMessage(m);
const activeJobs = new Set<number>();
const cancelled = new Set<number>();
let embedder: Promise<SpeakerEmbedder> | null = null;
let queue: Promise<void> = Promise.resolve();

class Undecodable extends Error {}

async function load(jobId: number): Promise<SpeakerEmbedder> {
  const { data: cfg } = await fetchManifest<{ files: Record<string, number> }>(
    packFileUrl(SPEAKER_PACK, SPEAKER_PACK.manifest),
  );
  if (!cfg) throw new Error("Konuşmacı modeli bulunamadı. Önce `npm run models` çalıştırılmalı.");
  const reqs = [
    ...SPEAKER_PACK.files.map((f) => ({ url: packFileUrl(SPEAKER_PACK, f), size: cfg.files[f] })),
    { url: ortWasmUrl, size: ORT_WASM_SIZE, approx: true },
  ];
  const batch = createBatchFetcher(reqs, (loaded, total) => post({ type: "download", jobId, loaded, total }));
  const wasm = await batch.get(SPEAKER_PACK.files.length);
  ort.env.wasm.wasmBinary = wasm.buffer as ArrayBuffer;
  // See asr.worker.ts: wasm threads load this script, not the worker bundle.
  if (import.meta.env.PROD) ort.env.wasm.wasmPaths = { mjs: new URL(ortMjsUrl, self.location.href) };
  ort.env.wasm.numThreads = self.crossOriginIsolated
    ? Math.max(1, Math.min(4, Math.ceil((navigator.hardwareConcurrency || 2) / 2)))
    : 1;
  ort.env.logLevel = "error";
  const emb = await SpeakerEmbedder.create(ort as unknown as Ort, await batch.get(0));
  batch.finish();
  ort.env.wasm.wasmBinary = undefined;
  return emb;
}

function getEmbedder(jobId: number) {
  if (!embedder) {
    embedder = load(jobId);
    embedder.catch(() => (embedder = null));
  }
  return embedder;
}

/** Yields slices of pre-decoded 16 kHz mono audio in small pieces. */
function* slicePcm(pcm: Float32Array | Pcm16, start: number, end: number): Generator<Float32Array> {
  const from = Math.max(0, Math.round(start * 16000));
  const to = Math.min(pcm.length, Math.round(end * 16000));
  const step = 16000 * 2;
  for (let i = from; i < to; i += step) yield pcmFloat(pcm, i, Math.min(to, i + step));
}

async function run(m: Extract<ToSpeakers, { type: "diarize" }>) {
  const started = performance.now();
  const model = await getEmbedder(m.jobId);
  if (cancelled.has(m.jobId)) return post({ type: "cancelled", jobId: m.jobId });

  if (m.pcm) {
    const labels = await diarizeStream(model, slicePcm(m.pcm, m.start, m.end), m.start, m.words, {
      speakers: m.speakers,
      onProgress: (done) => post({ type: "progress", jobId: m.jobId, phase: "compare", done }),
      isCancelled: () => cancelled.has(m.jobId),
    });
    if (!labels) return post({ type: "cancelled", jobId: m.jobId });
    post({ type: "done", jobId: m.jobId, labels, elapsed: (performance.now() - started) / 1000 });
    return;
  }

  const input = new Input({ source: new BlobSource(m.file!), formats: ALL_FORMATS });
  try {
    let track;
    try {
      track = await input.getPrimaryAudioTrack();
    } catch {
      throw new Undecodable();
    }
    if (!track) throw new Error("Bu dosyada ses kanalı yok.");
    if (!(await track.canDecode())) throw new Undecodable();
    post({ type: "progress", jobId: m.jobId, phase: "read", done: 0 });
    const labels = await diarizeStream(
      model,
      pcmChunks(new AudioSampleSink(track), track.sampleRate, m.start, m.end),
      m.start,
      m.words,
      {
        speakers: m.speakers,
        onProgress: (done) => post({ type: "progress", jobId: m.jobId, phase: "compare", done }),
        isCancelled: () => cancelled.has(m.jobId),
      },
    );
    if (!labels) return post({ type: "cancelled", jobId: m.jobId });
    post({ type: "done", jobId: m.jobId, labels, elapsed: (performance.now() - started) / 1000 });
  } finally {
    input.dispose();
  }
}

self.onmessage = (ev: MessageEvent<ToSpeakers>) => {
  const m = ev.data;
  if (m.type === "cancel") {
    if (activeJobs.has(m.jobId)) cancelled.add(m.jobId);
    return;
  }
  if (m.type === "unload") {
    for (const id of activeJobs) cancelled.add(id);
    queue = queue.then(async () => {
      const p = embedder;
      embedder = null;
      if (p) await p.then((e) => e.release()).catch(() => {});
      post({ type: "unloaded" });
    });
    return;
  }
  activeJobs.add(m.jobId);
  // One job at a time: a new one waits for the cancelled one to stop.
  queue = queue.then(() =>
    run(m)
      .catch((e) =>
        post({
          type: "error",
          jobId: m.jobId,
          message: e instanceof Error ? e.message : String(e),
          ...(e instanceof Undecodable && { undecodable: true }),
        }),
      )
      .finally(() => {
        activeJobs.delete(m.jobId);
        cancelled.delete(m.jobId);
      }),
  );
};
