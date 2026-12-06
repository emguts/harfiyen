// The models, loaded from disk on first use and managed by modelCache (LRU + idle eviction).
// Heavy FP16/Q4F16 models (Whisper, Mel-Roformer vocals) use DirectML GPU on Windows by default
// with automatic CPU fallback (override via HARFIYEN_EP=dml|cpu|auto).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ortNode from "onnxruntime-node";
import { SpeakerEmbedder } from "../../src/diarize";
import { FaceDetector } from "../../src/faces/detect";
import { DuyuEngine, type DuyuConfig } from "../../src/duyu";
import { Engine, type ModelConfig } from "../../src/engine";
import type { EncoderProvider, Ort } from "../../src/engine/models";
import type { SpeechEngine } from "../../src/engine/stream";
import { readBytes, readJson, requireUnit, type ModelId, type MtPair } from "./models";
import { Formatter, type FormatterConfig } from "../../src/punct/formatter";
import type { WordPieceVocab } from "../../src/punct/wordpiece";
import { Translator, type MtConfig, type MtVocab } from "../../src/mt/translator";
import { VocalModel, type VocalsConfig } from "../../src/separate/vocals";
import { WhisperEngine, type WhisperConfig } from "../../src/whisper";
import { modelCache, releaseAllModels } from "./modelCache";

export { releaseAllModels };

const ort = ortNode as unknown as Ort;

export type NodeGpuProvider = "dml" | "cpu";

const epEnv = (process.env.HARFIYEN_EP ?? "auto").trim().toLowerCase();
let activeGpuEp: NodeGpuProvider =
  epEnv === "cpu" ? "cpu" : epEnv === "dml" ? "dml" : process.platform === "win32" ? "dml" : "cpu";

/** Active execution provider used for GPU-accelerated models (Whisper & Mel-Roformer vocals). */
export function gpuExecutionProvider(): NodeGpuProvider {
  return activeGpuEp;
}

/** Runs `make` on DirectML when enabled, falling back to CPU automatically in `auto` mode. */
async function withGpuFallback<T>(label: string, make: (provider: EncoderProvider) => Promise<T>): Promise<T> {
  if (activeGpuEp !== "dml") return make("cpu");
  try {
    return await make("dml" as unknown as EncoderProvider);
  } catch (err) {
    if (epEnv === "dml") throw err;
    activeGpuEp = "cpu";
    console.error(`[harfiyen-mcp] ${label}: DirectML başlatılamadı, CPU'ya düşülüyor:`, err instanceof Error ? err.message : err);
    return make("cpu");
  }
}

const SPEECH_WEIGHT_MB: Record<ModelId, number> = {
  seda: 180,
  mihu: 75,
  duyu: 65,
  "whisper-turbo": 1500,
  "whisper-turbo-q4": 600,
};

async function loadSpeech(id: ModelId): Promise<SpeechEngine> {
  const dir = requireUnit(id);
  const file = (n: string) => join(dir, n);
  if (id === "seda") {
    const lodr = readFileSync(file("lodr.bin"));
    return Engine.create(
      ort,
      {
        config: readJson<ModelConfig>(file("model.json")),
        encoder: readBytes(file("encoder.webgpu.onnx")),
        decoder: readBytes(file("decoder.onnx")),
        joiner: readBytes(file("joiner.int8.onnx")),
        tokens: readFileSync(file("tokens.txt"), "utf8"),
        lm: readBytes(file("rnnlm.int8.onnx")),
        lodr: lodr.buffer.slice(lodr.byteOffset, lodr.byteOffset + lodr.byteLength) as ArrayBuffer,
        final: readBytes(file("encoder.final.webgpu.onnx")),
        vad: readBytes(file("silero_vad.onnx")),
      },
      "cpu",
      "cpu",
    );
  }
  // Mihu is Seda's engine without the language model and the final encoder.
  if (id === "mihu") {
    return Engine.create(
      ort,
      {
        config: readJson<ModelConfig>(file("model.json")),
        encoder: readBytes(file("encoder.webgpu.onnx")),
        decoder: readBytes(file("decoder.int8.onnx")),
        joiner: readBytes(file("joiner.int8.onnx")),
        tokens: readFileSync(file("tokens.txt"), "utf8"),
        vad: readBytes(file("silero_vad.onnx")),
      },
      "cpu",
      "cpu",
    );
  }
  if (id === "duyu") {
    return DuyuEngine.create(
      ort,
      {
        config: readJson<DuyuConfig>(file("model.json")),
        pre: readBytes(file("encoder_pre.onnx")),
        pass: readBytes(file("encoder_pass.onnx")),
        post: readBytes(file("encoder_post.onnx")),
        decoder: readBytes(file("decoder.onnx")),
        fbank: readBytes(file("fbank.bin")),
        pieces: readJson<string[]>(file("tokens.json")),
      },
      "cpu",
    );
  }
  const whisperFiles = {
    config: readJson<WhisperConfig>(file("model.json")),
    encoder: readBytes(file(id === "whisper-turbo" ? "encoder_model_fp16.onnx" : "encoder_model_q4f16.onnx")),
    decoder: readBytes(file("decoder_model_merged_q4f16.onnx")),
    vocab: readJson<Record<string, number>>(file("vocab.json")),
    vad: readBytes(file("silero_vad.onnx")),
  };
  return withGpuFallback(id, (ep) => WhisperEngine.create(ort, whisperFiles, ep, "cpu"));
}

export const speechEngine = (id: ModelId): Promise<SpeechEngine> =>
  modelCache.get(`speech:${id}`, SPEECH_WEIGHT_MB[id], () => loadSpeech(id));

export const formatter = (_: "punct"): Promise<Formatter> =>
  modelCache.get("punct", 35, async () => {
    const dir = requireUnit("punct");
    return Formatter.create(
      ort,
      readBytes(join(dir, "formatter.int8.onnx")),
      readJson<WordPieceVocab>(join(dir, "vocab.json")),
      readJson<FormatterConfig>(join(dir, "model.json")),
      "cpu",
    );
  });

export const translator = (pair: MtPair): Promise<Translator> => {
  const weightMb = pair === "tr-en" || pair === "en-tr" ? 380 : 150;
  return modelCache.get(`translate:${pair}`, weightMb, async () => {
    const dir = requireUnit(`translate-${pair}`);
    return Translator.create(
      ort,
      readBytes(join(dir, "encoder.int8.onnx")),
      readBytes(join(dir, "decoder.int8.onnx")),
      readJson<MtVocab>(join(dir, "spm.json")),
      readJson<MtConfig>(join(dir, "model.json")),
      "cpu",
    );
  });
};

export const speakerEmbedder = (_: "speakers"): Promise<SpeakerEmbedder> =>
  modelCache.get("speakers", 35, async () => {
    const dir = requireUnit("speakers");
    return SpeakerEmbedder.create(ort, readBytes(join(dir, "campplus.onnx")), "cpu");
  });

export const faceDetector = (_: "faces"): Promise<FaceDetector> =>
  modelCache.get("faces", 1, async () => FaceDetector.create(ort, readBytes(join(requireUnit("faces"), "yunet.onnx")), "cpu"));

export const vocalModel = (): Promise<VocalModel> =>
  modelCache.get("vocals", 460, async () => {
    const dir = requireUnit("vocals");
    const weights = readBytes(join(dir, "mel-roformer.fp16.onnx"));
    const cfg = readJson<VocalsConfig>(join(dir, "model.json"));
    return withGpuFallback("vocals", (ep) => VocalModel.create(ort, weights, cfg, ep));
  });
