// Chatterbox (src/tts/chatterbox.ts) on the CPU, with the voices the app's worker gives it (src/worker/tts.worker.ts):
// a ready-made one, or a speaker's own, taken from the cleanest of the stretches where they speak alone in the file
// (src/lib/voiceRefs.ts). As there, a line is read once at the model's own pace and time-stretched to fit (stretch.ts).
//
// The decoder's graph is large: planned the default way, opening it takes most of a minute; run in parallel mode
// onnxruntime skips that planning and it opens in seconds, reading the same.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ortNode from "onnxruntime-node";
import type { Ort } from "../../src/engine/models";
import { referenceScore, type VoiceReference } from "../../src/lib/voiceRefs";
import { Chatterbox, MAX_REFERENCE, type ChatterboxManifest, type ChatterboxSessions, type ChatterboxVoice } from "../../src/tts/chatterbox";
import { stretch } from "../../src/tts/stretch";
import { CHATTERBOX_VOICES, OWN_VOICE } from "../../src/tts/voice";
import { pcmChunks } from "./audio";
import { modelCache } from "./modelCache";
import { readJson, requireUnit } from "./models";

const ort = ortNode as unknown as Ort;

export { CHATTERBOX_VOICES, OWN_VOICE };

/** Where speakers' own voices come from: the file, and per speaker (-1: anyone) the stretches to choose from. */
export interface OwnVoiceSource {
  file: string;
  refs: VoiceReference[];
}

async function load(): Promise<Chatterbox> {
  const dir = requireUnit("voice-chatterbox");
  const meta = readJson<ChatterboxManifest>(join(dir, "model.json"));
  // From the paths, so each graph finds its .onnx_data beside it.
  const open = (name: string, parallel = false) =>
    ortNode.InferenceSession.create(join(dir, `${name}.onnx`), {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      logSeverityLevel: 3,
      ...(parallel && { executionMode: "parallel" as const }),
    });
  const sessions = {
    encoder: await open("speech_encoder_q8"),
    embed: await open("embed_tokens_v2"),
    lm: await open("language_model_v2_q4"),
    decoder: await open("conditional_decoder_n6", true),
  } as unknown as ChatterboxSessions;
  const files = new Map<string, Uint8Array>([["tokenizer.json", readFileSync(join(dir, "tokenizer.json"))]]);
  for (const v of meta.voices) files.set(v.file, readFileSync(join(dir, v.file)));
  return Chatterbox.withSessions(ort, meta, sessions, files);
}

/**
 * The model, loaded on first use and kept by the shared LRU/idle cache (about 870 MB). When the cache lets it go
 * (idle, over budget, or releaseAllModels() before Chrome), the voices and readings made with it go too.
 */
export function chatterbox(): Promise<Chatterbox> {
  return modelCache.get("voice:chatterbox-sessions", 870, load, async (cb) => {
    voices.clear();
    readings.clear();
    await cb.release();
  });
}

/** `map[key]`, marked as the most recently used. */
function touch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const v = map.get(key);
  if (v !== undefined) {
    map.delete(key);
    map.set(key, v);
  }
  return v;
}

/** Sets `map[key]` as the most recently used, dropping the least recently used beyond `kept`. */
function keep<K, V>(map: Map<K, V>, key: K, value: V, kept: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > kept) map.delete(map.keys().next().value as K);
}

/** `start`..`end` of `file`, mono at `rate`, at most MAX_REFERENCE seconds. */
async function readReference(file: string, start: number, end: number, rate: number): Promise<Float32Array | null> {
  try {
    const parts: Float32Array[] = [];
    for await (const c of pcmChunks(file, start, Math.min(end, start + MAX_REFERENCE), rate)) parts.push(c);
    const all = new Float32Array(parts.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of parts) {
      all.set(c, o);
      o += c.length;
    }
    return all;
  } catch {
    return null;
  }
}

const voices = new Map<string, Promise<{ voice: ChatterboxVoice; own: boolean }>>();
/** Lines read at their own pace, so one that must go faster is stretched rather than read again. */
const readings = new Map<string, Float32Array>();
const READINGS_KEPT = 48;
/** Encoded voices kept, least recently used dropped first: a ready-made pair plus a dub's speakers. */
const VOICES_KEPT = 16;

/**
 * The voice to read `who`'s line in: their own from the file when `style` is OWN_VOICE and a source is given, else
 * a ready-made one (male, female). `own` says whether it is theirs.
 */
function voiceFor(cb: Chatterbox, style: string, who: number | undefined, source: OwnVoiceSource | null) {
  const refs = style === OWN_VOICE && source ? refsOf(source, who) : [];
  const preset = (CHATTERBOX_VOICES as readonly string[]).includes(style) ? style : CHATTERBOX_VOICES[0];
  const key = refs.length ? `own:${source!.file}:${refs.map((r) => `${r.start}-${r.end}`).join(",")}` : `preset:${preset}`;
  let v = touch(voices, key);
  if (!v) {
    v = (async () => {
      let best: Float32Array | null = null;
      let score = -Infinity;
      for (const r of refs) {
        const x = await readReference(source!.file, r.start, r.end, cb.rate);
        const s = x ? referenceScore(x, cb.rate) : -Infinity;
        if (x && s > score) {
          score = s;
          best = x;
        }
      }
      const own = !!best?.length;
      return { voice: await cb.encode(own ? best! : cb.preset(preset)), own };
    })();
    const made = v;
    keep(voices, key, made, VOICES_KEPT);
    // Only this attempt's entry: a newer one under the same key (after a release) stays.
    made.catch(() => {
      if (voices.get(key) === made) voices.delete(key);
    });
  }
  return { key, voice: v };
}

/** The stretches `who`'s voice may be taken from: theirs, else those for anyone. */
function refsOf(source: OwnVoiceSource, who: number | undefined) {
  const own = source.refs.filter((r) => r.speaker === who);
  if (own.length) return own;
  const any = source.refs.filter((r) => r.speaker === -1);
  return any.length ? any : source.refs.slice(0, 1);
}

/** `text` read in `lang`, `speed` times faster than the model's own pace, at the model's rate (24 kHz). */
export async function speakChatterbox(
  text: string,
  lang: string,
  style: string,
  seed: number,
  speed: number,
  who: number | undefined,
  source: OwnVoiceSource | null,
): Promise<Float32Array> {
  const cb = await chatterbox();
  const v = voiceFor(cb, style, who, source);
  const key = `${v.key}|${lang}|${seed}|${text}`;
  let natural = touch(readings, key);
  if (!natural) {
    natural = await cb.speak(text, lang, (await v.voice).voice, seed);
    keep(readings, key, natural, READINGS_KEPT);
  }
  return stretch(natural, speed, cb.rate);
}

/** The model's sample rate, without loading it. */
export const CHATTERBOX_RATE = 24000;
