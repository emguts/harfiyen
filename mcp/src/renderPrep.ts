// Shared render preparation for both the ffmpeg/libass (captions.ts) and Chrome/WebGPU (chromeCaptions.ts) paths:
// resolves words, dub timing, bleeps, jump cuts, and single-pass loudness/bands extraction (avoiding double ffmpeg decode).

import { existsSync } from "node:fs";
import type { Word } from "../../src/engine";
import { bleepRanges } from "../../src/lib/bleep";
import { keptLength, keptParts, type JumpCut, type Kept } from "../../src/lib/cuts";
import { labelWords } from "../../src/lib/speakers";
import { probe, type MediaInfo } from "./audio";
import { dubKey, dubWavPath, loadDub, timeToDub, type DubMeta } from "./dub";
import { loudnessOf, planCuts, waveformOf, type Progress } from "./pipeline";
import type { Transcript } from "./transcript";

/**
 * The transcript's dub as the video uses it: mixed in (`dub: false` leaves it out), and the words in its language
 * given the voice's times so captions follow it. A dub made before the words changed is mixed in but not followed.
 */
export function dubFor(
  t: Transcript,
  o: { language: "transcript" | "translation" | "both"; dub?: boolean; followDub?: boolean },
  words: Word[],
  notes: string[],
): { dub: DubMeta | null; words: Word[]; followed: boolean } {
  const dub = o.dub === false || !existsSync(dubWavPath(t.id)) ? null : loadDub(t.id);
  if (!dub) return { dub, words, followed: false };
  const read = dub.language === "translation" ? t.translation?.words : t.words;
  const span = t.range ?? { start: 0, end: t.duration };
  const inSpan = t.range ? read?.filter((w) => w.end > t.range!.start && w.start < t.range!.end) : read;
  const rangeOk = span.start >= (dub.start ?? 0) - 0.05 && span.end <= dub.end + 0.05;
  if (!read || !rangeOk || (dubKey(read) !== dub.key && (!inSpan || dubKey(inSpan) !== dub.key))) {
    notes.push("Seslendirme eski: metin, çeviri ya da seçili bölüm sonradan değişti. Altyazı seslendirmenin zamanını izlemedi; dub yeniden çalıştırılmalı.");
    return { dub, words, followed: false };
  }
  if (o.followDub !== false && dub.language === o.language) return { dub, words: timeToDub(words, dub.lines, dub.clips), followed: true };
  return { dub, words, followed: false };
}

export interface AudioNeed {
  wantBands: boolean;
  wantLoudness: boolean;
  vocalsLoudness?: boolean;
}

export interface PreparedRender {
  info: MediaInfo;
  span: { start: number; end: number };
  words: Word[];
  secondaryWords?: Word[];
  dub: DubMeta | null;
  followed: boolean;
  cuts: { start: number; end: number }[];
  parts: Kept[];
  length: number;
  bleeps: { start: number; end: number }[];
  bands?: Float32Array;
  loudness?: Float32Array;
  notes: string[];
}

export async function prepareRender(
  t: Transcript,
  o: {
    language: "transcript" | "translation" | "both";
    dub?: boolean;
    followDub?: boolean;
    jumpCut?: Partial<JumpCut>;
    emphasis?: boolean;
  },
  getAudioNeed: (ctx: { info: MediaInfo; followed: boolean }) => AudioNeed,
  progress: Progress,
  audioProgressScale = 0.15,
): Promise<PreparedRender> {
  if (!t.source) throw new Error("Video için transkriptin bir ses ya da video dosyası olmalı.");
  const info = await probe(t.source);
  if (!info.hasAudio) throw new Error("Bu dosyada ses kanalı yok.");
  const span = t.range ?? { start: 0, end: t.duration };
  let words: Word[] = t.words;
  let secondaryWords: Word[] | undefined;
  if (o.language === "translation" || o.language === "both") {
    if (!t.translation) throw new Error("Bu transkriptin çevirisi yok; önce translate veya align_text(as_translation) çalıştırılmalı.");
    words = t.translation.words;
    if (o.language === "both") secondaryWords = t.words;
  }
  words = labelWords(words, t.speakers);

  const notes: string[] = [];
  const heard = dubFor(t, o, words, notes);
  const dub = heard.dub;
  const followed = heard.followed;
  words = heard.words;
  if (followed && o.emphasis) {
    notes.push("Sesle vurgula seslendirmeye hizalı altyazıda kullanılmadı: kelimelerin zamanı sesten gelmiyor.");
  }

  const keep = dub ? dub.clips.map((c) => ({ start: c.start, end: c.start + c.seconds })) : [];
  const hasManualCuts = t.words.some((w) => w.cut === true || w.cutGap === true);
  const needsCuts = Boolean(o.jumpCut) || hasManualCuts;
  const need = getAudioNeed({ info, followed });

  // Single-pass audio analysis: compute bands+loudness (or loudness-only) once and share across cuts & emphasis.
  let bands: Float32Array | undefined;
  let loudness: Float32Array | undefined;
  if (need.wantBands || (need.wantLoudness && need.vocalsLoudness)) {
    const wave = await waveformOf(
      t.source,
      span.end,
      (s) => progress(s * audioProgressScale, "ses okunuyor"),
      Boolean(need.vocalsLoudness),
    );
    bands = wave.bands;
    loudness = wave.loudness;
  } else if (needsCuts || need.wantLoudness) {
    progress(0, needsCuts ? "kesimler aranıyor" : "vurgulanacak kelimeler aranıyor");
    loudness = await loudnessOf(t.source, span.end);
  }

  const cuts = o.jumpCut
    ? await planCuts(t, o.jumpCut, keep, loudness)
    : hasManualCuts
      ? await planCuts(t, { on: false }, keep, loudness)
      : [];
  const parts = keptParts(span, cuts);
  if (!parts.length) throw new Error("Kesimlerden sonra videoda bir şey kalmıyor.");
  const bleeps = bleepRanges(t.words).filter((r) => r.end > span.start && r.start < span.end);
  const length = keptLength(parts);

  return { info, span, words, secondaryWords, dub, followed, cuts, parts, length, bleeps, bands, loudness, notes };
}
