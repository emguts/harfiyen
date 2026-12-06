// The web app's processing steps, run in Node: transcribe, punctuate, translate, tell speakers apart, find cuts.
// Each step reports progress as a 0..1 share.

import { diarize, Features } from "../../src/diarize";
import { downmix, Resampler, type DecodeOptions, type DecodingMethod, type LangChoice, type Word } from "../../src/engine";
import { OnlineFbank } from "../../src/engine/fbank";
import { applySpans, planSpans, type TextTiming } from "../../src/lib/align";
import { findCuts, DEFAULT_JUMP_CUT, type JumpCut } from "../../src/lib/cuts";
import { fromLabels } from "../../src/lib/speakers";
import { wordsIn } from "../../src/lib/trim";
import { placeTranslation, sourceKey, splitSentences, type Translation } from "../../src/lib/translation";
import { writeNumbers, type NumberMode } from "../../src/lib/numbers";
import { countFixes, fixWords, hotwords, type Term } from "../../src/lib/vocabulary";
import { BandTracker } from "../../src/render/aura";
import { plainWord } from "../../src/punct/turkish";
import type { VocalSeparator } from "../../src/separate/vocals";
import { WhisperEngine } from "../../src/whisper";
import { pcmChunks, probe, stereoPcmChunks } from "./audio";
import { signal, throwIfCancelled } from "./jobs";
import type { Waveform } from "./project";
import { formatter, speakerEmbedder, speechEngine, translator, vocalModel } from "./engines";
import { isMtLang, LANG_NAMES, langName, transcriptLang } from "./lang";
import { isReady, mtRoute, SPEECH_MODELS, type ModelId } from "./models";
import { MT_LANGS, type MtLang } from "../../src/engine/languages";
import type { Transcript } from "./transcript";

const MT_LIST = MT_LANGS.join(", ");

export type Progress = (share: number, message?: string) => void;

/** The app's three accuracy settings (Hızlı, Dengeli, En doğru) as Seda decoding. Whisper and Duyu ignore them. */
export type Accuracy = "fast" | "balanced" | "best";
export const METHODS: Record<Accuracy, DecodingMethod> = { fast: "greedy", balanced: "beam", best: "beam-lm" };

export type WhisperId = "whisper-turbo" | "whisper-turbo-q4";
const isWhisper = (id: ModelId): id is WhisperId => id === "whisper-turbo" || id === "whisper-turbo-q4";

export interface TranscribeOptions {
  file: string;
  model: ModelId;
  lang: LangChoice;
  accuracy: Accuracy;
  music?: boolean;
  vocals?: boolean;
  start?: number;
  end?: number;
  punctuate: boolean;
  numbers: NumberMode;
  /** "Özel kelimeler": the models are told to expect them, and the transcript is put right by them afterwards. */
  terms?: Term[];
}

const optionsFor = (accuracy: Accuracy, lang: LangChoice, music = false, vocals = false, terms: Term[] = []): DecodeOptions => ({
  method: METHODS[accuracy],
  lang,
  ...(music && { music: true }),
  ...(music && vocals && { vocals: true }),
  maxActivePaths: 4,
  lmScale: 0.6,
  lodrScale: -0.5,
  ...(terms.length && { hotwords: hotwords(terms) }),
});

/** Words as the model wrote them; Seda's have no punctuation or capitals yet. */
export async function recognize(
  o: TranscribeOptions,
  progress: Progress,
): Promise<{ words: Word[]; duration: number; detectedLang?: string }> {
  const music = Boolean(o.music || o.vocals);
  const vocals = Boolean(o.vocals);
  const info_ = SPEECH_MODELS[o.model];
  if (o.lang === "auto" && !isWhisper(o.model)) {
    throw new Error(`${info_.name} otomatik dil algılamayı desteklemiyor; Whisper (whisper-turbo veya whisper-turbo-q4) seçilmeli.`);
  }
  if (music && !isWhisper(o.model)) {
    throw new Error(`${info_.name} müzik modunu desteklemiyor; Whisper (whisper-turbo veya whisper-turbo-q4) seçilmeli.`);
  }
  if (o.lang !== "auto" && !info_.langs.includes(o.lang)) {
    throw new Error(`${info_.name} ${LANG_NAMES[o.lang] ?? o.lang} bilmiyor; Whisper seçilmeli.`);
  }
  const info = await probe(o.file);
  if (!info.hasAudio) throw new Error("Bu dosyada ses kanalı yok.");
  const start = o.start ?? 0;
  const end = Math.min(o.end ?? info.duration, info.duration);
  progress(0, `${info_.name} yükleniyor`);
  const engine = await speechEngine(o.model);
  let sep: VocalSeparator | null = null;
  if (music && vocals) {
    progress(0, "vokal ayırma modeli yükleniyor");
    sep = (await vocalModel()).separator();
  }
  const rec = engine.createRecognizer(optionsFor(o.accuracy, o.lang, music, vocals, o.terms));
  const words: Word[] = [];
  const take = () => words.push(...rec.takeCommitted());
  const span = Math.max(1, end - start);
  if (sep) {
    const resampler = new Resampler(sep.config.sampleRate, 16000);
    const tick = () => new Promise<void>((r) => setImmediate(r));
    let sepSamples = 0;
    const reportVocalProgress = () => {
      const sepShare = Math.min(1, sepSamples / (span * sep.config.sampleRate));
      const decShare = Math.min(1, rec.decodedSeconds / span);
      // Vocal separation leads decoding; blend both so progress moves right from the first chunk.
      const share = Math.min(0.99, sepShare * 0.45 + decShare * 0.55);
      progress(share, decShare > 0 ? "vokal ayrılıyor ve yazıya dökülüyor" : "vokal ayrılıyor");
    };
    const feed = async (monoAtSep: Float32Array, last = false) => {
      const pcm = resampler.process(monoAtSep, last);
      if (pcm.length) rec.acceptWaveform(pcm);
      if (last) rec.inputFinished();
      while (rec.isReady()) {
        throwIfCancelled();
        await rec.decodeChunk();
        take();
        reportVocalProgress();
        await tick();
      }
    };
    progress(0, "vokal ayrılıyor");
    for await (const stereo of stereoPcmChunks(o.file, sep.config.sampleRate, start, end)) {
      throwIfCancelled();
      const separated = await sep.push(stereo);
      sepSamples += stereo[0].length;
      reportVocalProgress();
      await tick();
      if (separated.length) await feed(separated);
    }
    throwIfCancelled();
    const tail = await sep.finish();
    if (tail.length) await feed(tail);
    await feed(new Float32Array(0), true);
  } else {
    for await (const pcm of pcmChunks(o.file, start, end)) {
      rec.acceptWaveform(pcm);
      while (rec.isReady()) {
        throwIfCancelled();
        await rec.decodeChunk();
        take();
        progress(Math.min(1, rec.decodedSeconds / span), "yazıya dökülüyor");
      }
    }
    rec.inputFinished();
    while (rec.isReady()) {
      throwIfCancelled();
      await rec.decodeChunk();
    }
  }
  rec.flush();
  take();
  progress(1);
  const detectedLang = o.lang === "auto" ? (rec.language ?? undefined) : undefined;
  // Times are the file's, as in the app.
  return {
    words: start ? words.map((w) => ({ ...w, start: w.start + start, end: w.end + start })) : words,
    duration: info.duration,
    detectedLang,
  };
}

/** Punctuation and capitals, as the app's applyPunct: words already in digits keep their writing. */
export async function punctuate(words: Word[], progress: Progress): Promise<Word[]> {
  throwIfCancelled();
  if (!words.length) return words;
  const model = await formatter("punct");
  throwIfCancelled();
  const written = await model.run(
    words.map((w) => plainWord(w.text) || w.text),
    (done, total) => {
      throwIfCancelled();
      progress(done / total, "noktalama");
    },
  );
  throwIfCancelled();
  const keep = (old: string, now: string) =>
    /\d/.test(old) ? old.replace(/[.,;:!?…]+$/, "") + (/[.,;:!?…]+$/.exec(now)?.[0] ?? "") : now;
  return words.map((w, i) => ({ ...w, text: keep(w.text, written[i]) }));
}

export async function transcribe(o: TranscribeOptions, progress: Progress) {
  const { words: raw, duration, detectedLang } = await recognize(o, (s, m) => progress(s * (o.punctuate ? 0.9 : 1), m));
  const lang = transcriptLang(o.lang, detectedLang);
  let words = raw;
  // Whisper and Duyu punctuate by themselves.
  if (o.punctuate && !SPEECH_MODELS[o.model].punctuates && lang === "tr") {
    words = await punctuate(words, (s, m) => progress(0.9 + s * 0.1, m));
  }
  words = writeNumbers(words, lang === "tr" ? o.numbers : "keep");
  // As in the app: punctuation, numbers, then the custom words put right (misheard forms, spelling, apostrophes).
  const fixed = o.terms?.length ? fixWords(words, o.terms, lang) : words;
  return { words: fixed, duration, detectedLang, fixes: countFixes(words, fixed) };
}

/** The language a transcript in `from` is translated into unless another is asked for: English, or Turkish for English. */
export const defaultTarget = (from: string): MtLang => (from === "en" ? "tr" : "en");

export async function translate(t: Transcript, progress: Progress, target?: MtLang): Promise<Translation> {
  throwIfCancelled();
  if (!t.words.length) throw new Error("Transkript boş.");
  const from = transcriptLang(t.lang, t.detectedLang);
  if (!isMtLang(from)) throw new Error(`Çeviri ${langName(from)} için yok; dil ${MT_LIST} arasında olmalı.`);
  const to = target ?? defaultTarget(from);
  if (to === from) throw new Error("Çeviri dili transkriptin diliyle aynı.");
  const route = mtRoute(from, to);
  progress(0, "çeviri modeli yükleniyor");
  // One after the other: each model is loaded before the sentences start.
  const chain = [];
  for (const pair of route) {
    throwIfCancelled();
    chain.push(await translator(pair));
  }
  const sentences = splitSentences(t.words);
  const texts: string[] = [];
  for (const [i, s] of sentences.entries()) {
    throwIfCancelled();
    progress(i / sentences.length, "çevriliyor");
    let text = s.text;
    for (const mt of chain) {
      throwIfCancelled();
      text = await mt.translate(text);
    }
    texts.push(text);
  }
  progress(1);
  return { lang: to, words: placeTranslation(t.words, sentences, texts), source: sourceKey(t.words) };
}

const joinFloats = (parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

async function readPcmSpan(file: string, start: number, end: number): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  for await (const pcm of pcmChunks(file, start, end)) parts.push(pcm);
  return joinFloats(parts);
}

async function readVocalsSpan(file: string, start: number, end: number, sep: VocalSeparator): Promise<Float32Array> {
  const resampler = new Resampler(sep.config.sampleRate, 16000);
  const parts: Float32Array[] = [];
  for await (const stereo of stereoPcmChunks(file, sep.config.sampleRate, start, end)) {
    throwIfCancelled();
    const vocals = await sep.push(stereo);
    if (vocals.length) parts.push(resampler.process(vocals, false));
  }
  throwIfCancelled();
  const tail = await sep.finish();
  if (tail.length) parts.push(resampler.process(tail, false));
  parts.push(resampler.process(new Float32Array(0), true));
  return joinFloats(parts);
}

/** Refines aligned text timings against the audio using Whisper cross-attention, span by span (src/worker/asr.worker.ts). */
export async function alignAudioSpans(
  t: Transcript,
  timing: TextTiming,
  opts: { model?: WhisperId; vocals?: boolean },
  progress: Progress,
): Promise<Word[]> {
  if (!t.source) throw new Error("Sesle ince ayar için transkriptin bir ses ya da video dosyası olmalı.");
  const duration = t.duration || (await probe(t.source)).duration;
  const spans = planSpans(timing, duration);
  if (!spans.length) return timing.words;
  const modelId: WhisperId =
    opts.model ?? (t.modelId && isWhisper(t.modelId) ? t.modelId : isReady("whisper-turbo") ? "whisper-turbo" : "whisper-turbo-q4");
  progress(0, `${SPEECH_MODELS[modelId].name} yükleniyor`);
  const engine = await speechEngine(modelId);
  if (!(engine instanceof WhisperEngine)) throw new Error("Sesle ince ayar yalnızca Whisper ile çalışır.");
  const useVocals = opts.vocals ?? Boolean(t.vocals);
  const vModel = useVocals ? (progress(0, "vokal ayırma modeli yükleniyor"), await vocalModel()) : null;
  const lang = transcriptLang(t.lang, t.detectedLang);
  const found: ({ start: number; end: number }[] | null)[] = [];
  for (const [n, s] of spans.entries()) {
    throwIfCancelled();
    progress(n / spans.length, `sesle ince ayar ${n + 1}/${spans.length}`);
    const pcm = vModel
      ? await readVocalsSpan(t.source, s.start, s.end, vModel.separator())
      : await readPcmSpan(t.source, s.start, s.end);
    throwIfCancelled();
    const slice = timing.words.slice(s.first, s.last + 1);
    const words = slice.map((w) => w.text);
    const lineStarts = slice.map((w) => Boolean(w.cue));
    found.push(await engine.alignText(pcm, s.start, words, lang, lineStarts));
  }
  progress(1);
  return applySpans(timing, spans, found);
}

/** Who speaks when: sets the transcript's speakers from the audio. */
export async function tellSpeakers(t: Transcript, speakers: number | undefined, progress: Progress) {
  if (!t.source) throw new Error("Konuşmacı ayırmak için transkriptin bir ses ya da video dosyası olmalı.");
  const start = t.range?.start ?? 0;
  const end = t.range?.end ?? t.duration;
  const words = wordsIn(t.words, t.range ?? null);
  progress(0, "model yükleniyor");
  const embedder = await speakerEmbedder("speakers");
  const audio = new Features();
  for await (const pcm of pcmChunks(t.source, start, end)) audio.push(pcm);
  audio.finish();
  const labels = await diarize(embedder, audio, start, words, {
    speakers,
    onProgress: (done) => progress(done, "sesler karşılaştırılıyor"),
    isCancelled: () => !!signal()?.aborted,
  });
  if (!labels) throw new Error("İptal edildi.");
  progress(1);
  return fromLabels(words, labels);
}

/** Speech loudness per BAND_RATE frame from the file's start, the way the recognizer's features give it. */
export async function loudnessOf(file: string, end?: number): Promise<Float32Array> {
  const fb = new OnlineFbank(80);
  const bands = new BandTracker();
  const take = () => fb.compute((f) => bands.push(f));
  for await (const pcm of pcmChunks(file, 0, end)) {
    fb.acceptWaveform(pcm);
    take();
  }
  fb.inputFinished();
  take();
  return bands.takeLoudness();
}

/** The stretches the jump cut would take out of the transcript's span, in file time. */
/** `keep`: sound that must stay as well (the dub's lines). `precomputedLoudness`: skips redundant ffmpeg decode. */
export async function planCuts(
  t: Transcript,
  jc: Partial<JumpCut>,
  keep: { start: number; end: number }[] = [],
  precomputedLoudness?: Float32Array,
) {
  if (!t.source) throw new Error("Boşluk kesmek için transkriptin bir ses ya da video dosyası olmalı.");
  const span = t.range ?? { start: 0, end: t.duration };
  const loudness = precomputedLoudness ?? (await loudnessOf(t.source, span.end));
  // A setting left out arrives as undefined, which would overwrite its default.
  const given = Object.fromEntries(Object.entries(jc).filter(([, v]) => v !== undefined));
  return findCuts(t.words, span, { ...DEFAULT_JUMP_CUT, on: true, ...given }, loudness, keep);
}

/** Peak amplitude per this many seconds, as the app's waveform (src/worker/protocol.ts). */
const PEAK_STEP = 0.1;

/**
 * What a project file stores of the sound: peaks for the timeline, aura bands and speech loudness. Whole file, from 0.
 * With `vocals` (and the vocal separation model installed): peaks and aura bands follow the full mix while speech
 * loudness follows the separated vocals, matching src/worker/asr.worker.ts.
 */
export async function waveformOf(file: string, duration: number, progress: Progress, vocals = false): Promise<Waveform> {
  const peaks = new Float32Array(Math.floor(duration / PEAK_STEP));
  const bands_: Float32Array[] = [];
  const loud: Float32Array[] = [];
  const step = Math.round(16000 * PEAK_STEP);
  let at = 0;
  const trackPeaks = (pcm: Float32Array) => {
    for (let i = 0; i < pcm.length; i++) {
      const k = Math.floor((at + i) / step);
      if (k < peaks.length) peaks[k] = Math.max(peaks[k], Math.abs(pcm[i]));
    }
    at += pcm.length;
  };
  if (vocals && isReady("vocals")) {
    const sep = (await vocalModel()).separator();
    const mixResampler = new Resampler(sep.config.sampleRate, 16000);
    const vocalResampler = new Resampler(sep.config.sampleRate, 16000);
    const mixFb = new OnlineFbank(80);
    const mixBands = new BandTracker();
    const vocalFb = new OnlineFbank(80);
    const vocalBands = new BandTracker();
    const pushMix = (pcm: Float32Array, last = false) => {
      if (pcm.length) {
        trackPeaks(pcm);
        mixFb.acceptWaveform(pcm);
      }
      if (last) mixFb.inputFinished();
      mixFb.compute((f) => mixBands.push(f));
      bands_.push(mixBands.take());
      mixBands.takeLoudness();
    };
    const pushVocals = (pcm: Float32Array, last = false) => {
      if (pcm.length) vocalFb.acceptWaveform(pcm);
      if (last) vocalFb.inputFinished();
      vocalFb.compute((f) => vocalBands.push(f));
      vocalBands.take();
      loud.push(vocalBands.takeLoudness());
    };
    for await (const stereo of stereoPcmChunks(file, sep.config.sampleRate, 0, duration)) {
      throwIfCancelled();
      pushMix(mixResampler.process(downmix(stereo), false));
      const separated = await sep.push(stereo);
      if (separated.length) pushVocals(vocalResampler.process(separated, false));
      progress(Math.min(1, at / 16000 / Math.max(1, duration)), "ses okunuyor");
    }
    throwIfCancelled();
    pushMix(mixResampler.process(new Float32Array(0), true), true);
    const tail = await sep.finish();
    if (tail.length) pushVocals(vocalResampler.process(tail, false));
    pushVocals(vocalResampler.process(new Float32Array(0), true), true);
    return { peaks, bands: joinFloats(bands_), loudness: joinFloats(loud) };
  }
  const fb = new OnlineFbank(80);
  const bands = new BandTracker();
  const take = () => {
    fb.compute((f) => bands.push(f));
    bands_.push(bands.take());
    loud.push(bands.takeLoudness());
  };
  for await (const pcm of pcmChunks(file, 0, duration)) {
    trackPeaks(pcm);
    fb.acceptWaveform(pcm);
    take();
    progress(Math.min(1, at / 16000 / Math.max(1, duration)), "ses okunuyor");
  }
  fb.inputFinished();
  take();
  return { peaks, bands: joinFloats(bands_), loudness: joinFloats(loud) };
}
