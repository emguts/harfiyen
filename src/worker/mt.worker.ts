/// <reference lib="webworker" />
// Translation: the transcript's sentences, one at a time, on the CPU, with a Marian (opus-mt) model per direction.
// A pair with no English at either end goes through English: each sentence is translated twice.

import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import type { Ort } from "../engine/models";
import { MT_PACKS, packFileUrl, type MtPair } from "../models";
import { Translator, type MtConfig, type MtVocab } from "../mt/translator";
import { createBatchFetcher, fetchManifest } from "./modelStore";

declare const self: DedicatedWorkerGlobalScope;

export type ToMt =
  | { type: "translate"; jobId: number; pairs: MtPair[]; sentences: string[] }
  | { type: "cancel"; jobId: number }
  | { type: "unload" };

export type FromMt =
  | { type: "download"; jobId: number; loaded: number; total: number }
  | { type: "progress"; jobId: number; done: number; total: number }
  | { type: "done"; jobId: number; texts: string[]; elapsed: number }
  | { type: "cancelled"; jobId: number }
  | { type: "error"; jobId: number; message: string }
  | { type: "unloaded" };

/** Approximate; the real size is settled once the download finishes. */
const ORT_WASM_SIZE = 26_800_000;

const post = (m: FromMt) => self.postMessage(m);
const activeJobs = new Set<number>();
const cancelled = new Set<number>();
const translators = new Map<MtPair, Promise<Translator>>();
/** The runtime is set up once, with the first model. */
let runtime = false;
let queue: Promise<void> = Promise.resolve();

async function load(jobId: number, pair: MtPair): Promise<Translator> {
  const MT_PACK = MT_PACKS[pair];
  const { data: cfg } = await fetchManifest<MtConfig>(packFileUrl(MT_PACK, MT_PACK.manifest));
  if (!cfg) throw new Error("Çeviri modeli bulunamadı. Önce `npm run models` çalıştırılmalı.");
  const needRuntime = !runtime;
  const reqs = [
    ...MT_PACK.files.map((f) => ({ url: packFileUrl(MT_PACK, f), size: cfg.files[f] })),
    ...(needRuntime ? [{ url: ortWasmUrl, size: ORT_WASM_SIZE, approx: true }] : []),
  ];
  const batch = createBatchFetcher(reqs, (loaded, total) => post({ type: "download", jobId, loaded, total }));
  if (needRuntime) setUpRuntime(await batch.get(MT_PACK.files.length));
  const spm = await batch.get(2);
  const vocab: MtVocab = JSON.parse(new TextDecoder().decode(spm));
  const tr = await Translator.create(ort as unknown as Ort, () => batch.get(0), () => batch.get(1), vocab, cfg);
  batch.finish();
  ort.env.wasm.wasmBinary = undefined;
  return tr;
}

function setUpRuntime(wasm: Uint8Array) {
  runtime = true;
  ort.env.wasm.wasmBinary = wasm.buffer as ArrayBuffer;
  // See asr.worker.ts: wasm threads load this script, not the worker bundle.
  if (import.meta.env.PROD) ort.env.wasm.wasmPaths = { mjs: new URL(ortMjsUrl, self.location.href) };
  ort.env.wasm.numThreads = self.crossOriginIsolated
    ? Math.max(1, Math.min(4, Math.ceil((navigator.hardwareConcurrency || 2) / 2)))
    : 1;
  ort.env.logLevel = "error";
}

/** Keeps only the active translation chain loaded; evicts and releases unused directions. */
async function evictUnused(keep: Set<MtPair>) {
  for (const [pair, p] of [...translators.entries()]) {
    if (keep.has(pair)) continue;
    translators.delete(pair);
    await p.then((t) => t.release()).catch(() => {});
  }
}

function getTranslator(jobId: number, pair: MtPair) {
  let t = translators.get(pair);
  if (!t) {
    t = load(jobId, pair);
    translators.set(pair, t);
    t.catch(() => translators.delete(pair));
  }
  return t;
}

async function translate(jobId: number, pairs: MtPair[], sentences: string[]) {
  const started = performance.now();
  await evictUnused(new Set(pairs));
  // One after the other: the downloads share one progress bar.
  const chain: Translator[] = [];
  for (const pair of pairs) chain.push(await getTranslator(jobId, pair));
  const texts: string[] = [];
  for (let i = 0; i < sentences.length; i++) {
    if (cancelled.has(jobId)) return post({ type: "cancelled", jobId });
    post({ type: "progress", jobId, done: i, total: sentences.length });
    let text = sentences[i];
    for (const mt of chain) text = await mt.translate(text);
    texts.push(text);
  }
  post({ type: "done", jobId, texts, elapsed: (performance.now() - started) / 1000 });
}

self.onmessage = (ev: MessageEvent<ToMt>) => {
  const m = ev.data;
  if (m.type === "cancel") {
    if (activeJobs.has(m.jobId)) cancelled.add(m.jobId);
    return;
  }
  if (m.type === "unload") {
    for (const id of activeJobs) cancelled.add(id);
    queue = queue.then(async () => {
      await evictUnused(new Set());
      post({ type: "unloaded" });
    });
    return;
  }
  activeJobs.add(m.jobId);
  // One job at a time: a new one waits for the cancelled one to stop.
  queue = queue.then(() =>
    translate(m.jobId, m.pairs, m.sentences)
      .catch((e) => post({ type: "error", jobId: m.jobId, message: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        activeJobs.delete(m.jobId);
        cancelled.delete(m.jobId);
      }),
  );
};
