import { useCallback, useEffect, useRef, useState } from "react";
import { buildCues, cueText, importedCues, READING_RULES } from "./cues";
import type { Word } from "../engine";
import { dubWav, type DubClip } from "../tts/dub";
import type { StoredDub } from "./projectStore";
import { RATE } from "../tts/ema";
import { splitSentences } from "./translation";
import type { DubLine, DubOverflow, DubSource, FromTts, ToTts } from "../worker/tts.worker";
import { sameVoice, type DubLang, type Voice, type VoiceModel } from "../tts/voice";
import { useIdleWorker } from "./useIdleWorker";

export type { DubLang, DubOverflow, DubSource, Voice, VoiceModel };
export { DEFAULT_VOICE, fitVoice, isOwnVoice, sameVoice, sameVoices, voiceFor } from "../tts/voice";

/** Unload and terminate the idle TTS worker after 30s so its ONNX/WebGPU/WASM memory is reclaimed. */
const IDLE_MS = 30_000;
/** Read when the transcript has no line yet. */
const SAMPLE: Record<DubLang, string> = {
  tr: "Merhaba, seslendirme bu sesle yapılacak.",
  en: "Hello, the dub will be read in this voice.",
  de: "Hallo, die Synchronisation wird mit dieser Stimme gesprochen.",
  fr: "Bonjour, le doublage sera lu avec cette voix.",
  es: "Hola, el doblaje se leerá con esta voz.",
  ru: "Здравствуйте, дубляж будет озвучен этим голосом.",
};

/**
 * Read a sentence at a time: a translation, and any language but Turkish. A translated sentence keeps its
 * source's start, but its words are not timed, so caption lines would cut it at made-up places; read whole, it
 * also sounds like one sentence. A Turkish transcript is read a caption line at a time.
 */
export const dubBySentence = (voiceLang: DubLang, transcriptLang: string) =>
  voiceLang !== transcriptLang || voiceLang !== "tr";

/** Turn plain user text into timed placeholder words (one cue per sentence or line). */
export function wordsFromText(text: string): Word[] {
  const sentences = text
    .split(/(?:\r?\n)+|(?<=[.!?…]["'”’»)\]]*)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: Word[] = [];
  let t = 0;
  for (const s of sentences) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (out.length) t += 1.5;
    parts.forEach((w, i) => {
      const d = ([...w].length + 1) * 0.06;
      out.push({ text: w, start: t, end: t + d, ...(i === 0 && { cue: true }) });
      t += d;
    });
  }
  return out;
}

/** Plain text of `words`, one cue per line. */
export function textFromWords(words: Word[]): string {
  const cues = importedCues(words) ?? buildCues(words, READING_RULES);
  return cues.map(cueText).join("\n");
}

/**
 * What the dub reads: `words` a sentence or a caption line at a time (dubBySentence). Words that carry their
 * speaker (labelWords) are read a speaker at a time too: a line where another one takes over is cut there, so
 * each part can be read in its own speaker's voice.
 */
function dubLines(words: Word[], bySentence: boolean): SpokenLine[] {
  return lines(words, bySentence).flatMap((l) => bySpeaker(words, l));
}

function bySpeaker(words: Word[], l: SpokenLine): SpokenLine[] {
  const speaker = words[l.first]?.speaker;
  if (speaker === undefined) return [l];
  const out: SpokenLine[] = [];
  let from = l.first;
  const close = (to: number) => {
    const part = words.slice(from, to);
    out.push({
      start: part[0].start,
      end: part[part.length - 1].end,
      text: part.map((w) => w.text).join(" "),
      first: from,
      count: to - from,
      speaker: part[0].speaker,
    });
    from = to;
  };
  const to = l.first + l.count;
  for (let i = l.first + 1; i < to; i++) if (words[i].speaker !== words[i - 1].speaker) close(i);
  // A line said by one speaker keeps its own text, as it was put together.
  if (from === l.first) return [{ ...l, speaker }];
  close(to);
  return out;
}

function lines(words: Word[], bySentence: boolean): SpokenLine[] {
  const imported = importedCues(words);
  if (imported)
    return imported.map((c) => ({
      start: c.start,
      end: c.end,
      text: cueText(c),
      first: c.first,
      count: c.words.length,
    }));
  if (bySentence)
    return splitSentences(words).map((s) => ({
      start: words[s.first].start,
      end: words[s.first + s.count - 1].end,
      text: s.text,
      first: s.first,
      count: s.count,
    }));
  return buildCues(words, READING_RULES).map((c) => ({
    start: c.start,
    end: c.end,
    text: cueText(c),
    first: c.first,
    count: c.words.length,
  }));
}

/** A line of the dub, and the `count` words from `first` it reads; `speaker`, who says them, when known. */
interface SpokenLine extends DubLine {
  first: number;
  count: number;
  speaker?: number;
}

type StoredClip = StoredDub["clips"][number];

function floatToInt16(src: Float32Array): Int16Array {
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    out[i] = Math.round((v < -1 ? -1 : v > 1 ? 1 : v) * 32767);
  }
  return out;
}

function int16ToFloat(src: Int16Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] / 32768;
  return out;
}

/** Build a 16-bit WAV directly from Int16 clips without expanding to Float32. */
function dubWavInt16(clips: StoredClip[], duration: number): Blob {
  const last = clips.at(-1);
  const end = Math.max(duration, last ? last.start + last.audio.length / RATE : 0);
  const n = Math.ceil(end * RATE);
  const head = new DataView(new ArrayBuffer(44));
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) head.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  head.setUint32(4, 36 + 2 * n, true);
  str(8, "WAVEfmt ");
  head.setUint32(16, 16, true);
  head.setUint16(20, 1, true);
  head.setUint16(22, 1, true);
  head.setUint32(24, RATE, true);
  head.setUint32(28, RATE * 2, true);
  head.setUint16(32, 2, true);
  head.setUint16(34, 16, true);
  str(36, "data");
  head.setUint32(40, 2 * n, true);
  const parts: BlobPart[] = [head];
  const step = 60 * RATE;
  for (let base = 0; base < n; base += step) {
    const frames = Math.min(step, n - base);
    const pcm = new Int16Array(frames);
    for (const c of clips) {
      const at = Math.round(c.start * RATE) - base;
      if (at >= frames) break;
      if (at + c.audio.length <= 0) continue;
      const src = Math.max(0, -at);
      pcm.set(c.audio.subarray(src, Math.min(c.audio.length, frames - at)), at + src);
    }
    parts.push(pcm);
  }
  return new Blob(parts, { type: "audio/wav" });
}

/**
 * The words as the dub says them: each line's words moved and stretched, in proportion, onto the span its clip
 * takes. A translated line's words share its span by length, so they keep doing so. Words the dub has no clip
 * for keep their times.
 */
function timeToDub(
  words: Word[],
  lines: SpokenLine[],
  clips: { line: number; start: number; audio: { length: number } }[],
): Word[] {
  const out = words.slice();
  for (const c of clips) {
    const l = lines[c.line];
    if (!l?.count) continue;
    const from = words[l.first].start;
    const span = words[l.first + l.count - 1].end - from;
    const scale = span > 0 ? c.audio.length / RATE / span : 0;
    for (let i = l.first; i < l.first + l.count; i++) {
      const w = words[i];
      out[i] = { ...w, start: c.start + (w.start - from) * scale, end: c.start + (w.end - from) * scale };
    }
  }
  return out;
}

/**
 * A fingerprint of the words a dub reads (FNV-1a over their text and start times): the dub is out of date once
 * it changes. Kept with the project, so a reopened dub knows too.
 */
export function dubKey(words: Word[]): string {
  let h = 0x811c9dc5;
  for (const w of words) {
    // Who says a word only counts when the speakers are read in their own voices (the words then carry it).
    const s = `${w.text}@${Math.round(w.start * 1000)}${w.speaker === undefined ? "" : `#${w.speaker}`} `;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  }
  return `${words.length}:${(h >>> 0).toString(16)}`;
}

/**
 * Backing Int16 clip arrays for each finished `DubState`, halving idle RAM vs retaining Float32 clips
 * permanently while still exposing `DubClip[]` lazily when a video export reads `dub.clips`.
 */
const pcm16ByState = new WeakMap<object, StoredClip[]>();

function makeDoneState(
  pcm16: StoredClip[],
  rest: Omit<Extract<DubState, { status: "done" }>, "status" | "clips" | "spans">,
): Extract<DubState, { status: "done" }> {
  const spans = pcm16.map((c) => ({ start: c.start, end: c.start + c.audio.length / RATE }));
  const done: Extract<DubState, { status: "done" }> = {
    status: "done",
    ...rest,
    spans,
    get clips(): DubClip[] {
      return pcm16.map((c) => ({ line: c.line, start: c.start, audio: int16ToFloat(c.audio) }));
    },
  };
  pcm16ByState.set(done, pcm16);
  return done;
}

/** A finished dub as the project keeps it: the speech in 16 bits, half the room. */
export function storedDub(d: Extract<DubState, { status: "done" }>): StoredDub {
  const existing = pcm16ByState.get(d);
  return {
    voice: d.voice,
    ...(d.voices.length && { voices: d.voices }),
    key: d.key,
    end: d.end,
    duration: d.duration,
    overflow: d.overflow,
    elapsed: d.elapsed,
    clips:
      existing ??
      d.clips.map((c) => ({
        line: c.line,
        start: c.start,
        audio: floatToInt16(c.audio),
      })),
  };
}

/** A short sample of the voice: model download, then synthesis, then playback. */
export type PreviewState =
  | { status: "idle" }
  | { status: "download"; loaded: number; total: number }
  | { status: "running" }
  | { status: "playing" };

export type DubState =
  | { status: "idle" }
  | { status: "download"; loaded: number; total: number }
  | { status: "running"; done: number; total: number }
  /**
   * `key` (dubKey of the words read), `voice` and `end` are what it was made from, to tell when it is out of
   * date; `timed`, the words at the times the dub says them, for captions that follow it. `overflow`: the last
   * line heard still runs past `end`. `restored`: read back from the project, not made now.
   */
  | {
      status: "done";
      clips: DubClip[];
      /** Precomputed clip time ranges, avoiding lazy Float32 expansion when checking jump-cut overlaps. */
      spans: { start: number; end: number }[];
      url: string;
      key: string;
      duration: number;
      timed: Word[];
      restored?: boolean;
      voice: Voice;
      /** Per speaker, the voice they were read in; empty when everyone was read in `voice`. */
      voices: Voice[];
      end: number;
      overflow: DubOverflow | null;
      elapsed: number;
    }
  | { status: "error"; message: string };

export interface DubResult {
  clips: DubClip[];
  wav: Blob;
  duration: number;
  timed: Word[];
  voice: Voice;
  elapsed: number;
}

/** Reads the transcript aloud with the chosen voice model in its own worker, one line at a time. */
export function useDubber() {
  const dubBusy = useRef(false);
  const previewBusy = useRef(false);
  const pending = useRef<{
    words: Word[];
    lines: SpokenLine[];
    duration: number;
    end: number;
    voice: Voice;
    voices: Voice[];
    onDone?: (r: DubResult) => void;
  } | null>(null);
  const [state, setState] = useState<DubState>({ status: "idle" });
  // Previews run alongside a finished dub without touching it, so they count their own jobs; the worker sees
  // them as negative ids.
  const previewId = useRef(0);
  const sample = useRef<HTMLAudioElement | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });

  const stopSample = useCallback(() => {
    const a = sample.current;
    if (!a) return;
    sample.current = null;
    a.pause();
    const src = a.src;
    a.removeAttribute("src");
    a.load();
    if (src) URL.revokeObjectURL(src);
  }, []);

  const { jobId, ensure, post, armIdle } = useIdleWorker<FromTts>({
    create: () => new Worker(new URL("../worker/tts.worker.ts", import.meta.url), { type: "module" }),
    locale: true,
    idleMs: IDLE_MS,
    unload: true,
    isBusy: () => dubBusy.current || previewBusy.current,
    onMessage: (m) => {
      if (m.type === "unloaded") return;
      if (m.jobId < 0) {
        if (m.jobId !== -previewId.current) return;
        if (m.type === "download") setPreview({ status: "download", loaded: m.loaded, total: m.total });
        else if (m.type === "error" || m.type === "cancelled") {
          previewBusy.current = false;
          setPreview({ status: "idle" });
          armIdle();
        } else if (m.type === "preview") {
          previewBusy.current = false;
          armIdle();
          stopSample();
          const a = new Audio(URL.createObjectURL(dubWav([{ line: 0, start: 0, audio: m.audio }], m.audio.length / RATE)));
          a.onended = () => {
            stopSample();
            setPreview({ status: "idle" });
          };
          sample.current = a;
          setPreview({ status: "playing" });
          void a.play().catch(() => a.onended?.(new Event("ended")));
        }
        return;
      }
      if (m.jobId !== jobId.current) return;
      switch (m.type) {
        case "download":
          setState({ status: "download", loaded: m.loaded, total: m.total });
          break;
        case "progress":
          setState({ status: "running", done: m.done, total: m.total });
          break;
        case "done": {
          const p = pending.current;
          pending.current = null;
          dubBusy.current = false;
          armIdle();
          if (!p) break;
          const { words, lines, duration, end, voice, voices, onDone } = p;
          const last = m.clips.at(-1);
          const totalDuration = Math.max(duration, last ? last.start + last.audio.length / RATE : 0);
          const pcm16: StoredClip[] = m.clips.map((c) => ({
            line: c.line,
            start: c.start,
            audio: floatToInt16(c.audio),
          }));
          const wav = dubWavInt16(pcm16, totalDuration);
          const url = URL.createObjectURL(wav);
          const timed = timeToDub(words, lines, pcm16);
          const key = end > 0 ? dubKey(words) : dubKey(timed);
          const finalEnd = end > 0 ? end : totalDuration;
          setState(
            makeDoneState(pcm16, {
              url,
              key,
              duration: totalDuration,
              timed,
              voice,
              voices,
              end: finalEnd,
              overflow: m.overflow,
              elapsed: m.elapsed,
            }),
          );
          onDone?.({ clips: m.clips, wav, duration: totalDuration, timed, voice, elapsed: m.elapsed });
          break;
        }
        case "cancelled":
          pending.current = null;
          dubBusy.current = false;
          setState({ status: "idle" });
          armIdle();
          break;
        case "error":
          pending.current = null;
          dubBusy.current = false;
          setState({ status: "error", message: m.message });
          armIdle();
          break;
      }
    },
    onCrash: (message) => {
      jobId.current++;
      previewId.current++;
      const running = dubBusy.current;
      dubBusy.current = false;
      previewBusy.current = false;
      pending.current = null;
      if (running) setState({ status: "error", message });
      setPreview((p) => (p.status === "playing" ? p : { status: "idle" }));
    },
  });

  useEffect(
    () => () => {
      dubBusy.current = false;
      previewBusy.current = false;
      pending.current = null;
      stopSample();
    },
    [stopSample],
  );

  // Free the previous result when it is replaced.
  const url = state.status === "done" ? state.url : null;
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  /**
   * `end`: where the dub must be over by (the video's end, or the trim's); 0 for standalone text. `voices`: per
   * speaker, the voice they are read in, for words that carry their speaker; empty reads everyone in `voice`.
   * `source`: where the speakers' own voices are taken from, for those read in them.
   */
  const dub = useCallback(
    (
      words: Word[],
      duration: number,
      end: number,
      voice: Voice,
      bySentence: boolean,
      onDone?: (r: DubResult) => void,
      voices: Voice[] = [],
      source?: DubSource,
    ) => {
      if (dubBusy.current) {
        post({ type: "cancel", jobId: jobId.current } satisfies ToTts);
      }
      const id = ++jobId.current;
      dubBusy.current = true;
      const lines = dubLines(words, bySentence);
      pending.current = { words, lines, duration, end, voice, voices, onDone };
      setState({ status: "running", done: 0, total: 0 });
      ensure().postMessage({
        type: "dub",
        jobId: id,
        lines: lines.map(({ start, end, text, speaker }) => {
          const own = speaker === undefined ? undefined : voices[speaker];
          return {
            start,
            end,
            text,
            ...(own && !sameVoice(own, voice) && { voice: own }),
            ...(speaker !== undefined && { speaker }),
          };
        }),
        duration,
        end,
        voice,
        source,
      } satisfies ToTts);
    },
    [ensure],
  );

  /**
   * Reads the first line of `words` with `voice` (the first `speaker` says, when given); a second call while one
   * runs stops it. `voiceSource`: where a speaker's own voice is taken from.
   */
  const listen = useCallback(
    (
      words: Word[],
      voice: Voice,
      bySentence: boolean,
      sampleText?: string,
      speaker?: number,
      voiceSource?: DubSource,
    ) => {
      stopSample();
      if (previewBusy.current) {
        post({ type: "cancel", jobId: -previewId.current } satisfies ToTts);
        previewBusy.current = false;
      }
      const id = ++previewId.current;
      // A sample already on its way is dropped when it arrives: its id is out of date.
      if (preview.status !== "idle") {
        setPreview({ status: "idle" });
        armIdle();
        return;
      }
      const source = sampleText?.trim() ? wordsFromText(sampleText) : words;
      const read = dubLines(source, bySentence);
      const line = speaker === undefined ? read[0] : read.find((l) => l.speaker === speaker);
      const text = line?.text.trim() || SAMPLE[voice.lang];
      previewBusy.current = true;
      setPreview({ status: "running" });
      ensure().postMessage({
        type: "preview",
        jobId: -id,
        text,
        voice,
        ...(line?.speaker !== undefined && { speaker: line.speaker }),
        source: voiceSource,
      } satisfies ToTts);
    },
    [ensure, stopSample, preview.status, armIdle],
  );

  const cancel = useCallback(() => {
    post({ type: "cancel", jobId: jobId.current } satisfies ToTts);
    jobId.current++;
    dubBusy.current = false;
    pending.current = null;
    setState({ status: "idle" });
    armIdle();
  }, [armIdle]);

  const reset = useCallback(() => {
    if (dubBusy.current) {
      post({ type: "cancel", jobId: jobId.current } satisfies ToTts);
      dubBusy.current = false;
    }
    jobId.current++;
    pending.current = null;
    setState({ status: "idle" });
    armIdle();
  }, [armIdle]);

  /** A dub kept with the project; `words` are those it should read now, for its captions' times. */
  const restore = useCallback(
    (d: StoredDub, words: Word[], bySentence: boolean) => {
      if (dubBusy.current) {
        post({ type: "cancel", jobId: jobId.current } satisfies ToTts);
        dubBusy.current = false;
      }
      jobId.current++;
      pending.current = null;
      // Out of date (the words changed since): shown as such, its captions not used.
      const timed = d.key === dubKey(words) ? timeToDub(words, dubLines(words, bySentence), d.clips) : words;
      setState(
        makeDoneState(d.clips, {
          url: URL.createObjectURL(dubWavInt16(d.clips, d.duration)),
          key: d.key,
          duration: d.duration,
          timed,
          restored: true,
          voice: d.voice,
          voices: d.voices ?? [],
          end: d.end,
          overflow: d.overflow,
          elapsed: d.elapsed,
        }),
      );
      armIdle();
    },
    [armIdle],
  );

  return { state, dub, cancel, reset, restore, preview, listen };
}

/** How loud the file's own sound stays under the dub: from silent up to half. */
export const MAX_ORIGINAL = 0.5;

/**
 * Plays the dub in step with the media element, whose own sound is turned down to `original` (0 to 1)
 * meanwhile. The media element stays the clock: the dub follows its play, pause, seek, rate and mute.
 * `volume` is the listener's level and scales both; without a dub it is the element's volume.
 */
export function useDubPlayback(
  el: HTMLMediaElement | null,
  url: string | null,
  on: boolean,
  original: number,
  volume = 1,
) {
  const level = useRef(volume);
  level.current = volume;
  const playing = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (!el || !url || !on) return;
    const dub = new Audio(url);
    playing.current = dub;
    const sync = () => {
      dub.playbackRate = el.playbackRate;
      dub.muted = el.muted;
      dub.volume = level.current;
      if (Math.abs(dub.currentTime - el.currentTime) > 0.15) dub.currentTime = el.currentTime;
      if (el.paused) dub.pause();
      else void dub.play().catch(() => {});
    };
    const events = ["play", "pause", "ended", "seeked", "ratechange", "volumechange", "timeupdate"];
    events.forEach((e) => el.addEventListener(e, sync));
    sync();
    return () => {
      events.forEach((e) => el.removeEventListener(e, sync));
      dub.pause();
      dub.removeAttribute("src");
      dub.load();
      playing.current = null;
    };
  }, [el, url, on]);
  // Apart, so moving a level does not restart the dub.
  useEffect(() => {
    if (playing.current) playing.current.volume = volume;
    if (!el) return;
    const own = url && on ? Math.max(0, Math.min(1, original)) : 1;
    el.volume = Math.max(0, Math.min(1, own * volume));
  }, [el, url, on, original, volume]);
}
