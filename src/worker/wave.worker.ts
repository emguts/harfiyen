/// <reference lib="webworker" />
// The waveform of a file, read as soon as it opens: the timeline shows it
// before anything is transcribed, so the part to use can be picked by eye.
// The audio is decoded once, to 16 kHz mono: the peaks are the same measure
// as transcription's (the peak of that signal per PEAK_STEP), and the decoded
// audio is handed back, so transcription and speaker diarization do not decode
// the file again (src/lib/sharedPcm.ts).

import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import { PEAK_STEP } from "./protocol";
import { pcmChunks, writePcm16, type Pcm16 } from "./pcm";

declare const self: DedicatedWorkerGlobalScope;

export type ToWave = { type: "read"; id: number; file: File } | { type: "stop" };

/**
 * `peaks` is everything read so far (zeros past it); `done` once the file has been read to its end,
 * with `pcm` the whole audio at 16 kHz (missing for a file too long to keep).
 */
export type FromWave =
  | { id: number; peaks: Float32Array; done: false }
  | { id: number; peaks: Float32Array; done: true; pcm?: Pcm16; elapsed: number }
  | { id: number; error: true };

/** How often the timeline gets what has been read so far, in milliseconds. */
const POST_EVERY = 250;
const RATE = 16000;
const PER_PEAK = Math.round(PEAK_STEP * RATE);
/** Longer files are not kept decoded (3 h ≈ 345 MB); transcription decodes them itself. */
const MAX_KEEP_SECONDS = 3 * 3600;

let current = 0;
let queue: Promise<void> = Promise.resolve();

function alloc(samples: number): Pcm16 {
  const bytes = samples * 2;
  return new Int16Array(self.crossOriginIsolated ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes));
}

async function read(id: number, file: File) {
  if (id !== current) return;
  const started = performance.now();
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (id !== current) return;
    if (!track || !(await track.canDecode())) throw new Error("no audio");
    const duration = await input.computeDuration();
    const peaks = new Float32Array(Math.ceil(duration / PEAK_STEP) + 1);
    // A little room past the reported duration; grown if the file runs longer.
    let pcm: Pcm16 | null = duration <= MAX_KEEP_SECONDS ? alloc(Math.ceil((duration + 1) * RATE)) : null;
    let at = 0;
    let last = performance.now();
    for await (const chunk of pcmChunks(new AudioSampleSink(track), track.sampleRate, 0, Infinity)) {
      if (id !== current) return;
      if (pcm && at + chunk.length > pcm.length) {
        const more: Pcm16 = alloc(Math.max(at + chunk.length, Math.ceil(pcm.length * 1.25)));
        more.set(pcm.subarray(0, at));
        pcm = more;
      }
      if (pcm) writePcm16(pcm, at, chunk);
      for (let i = 0; i < chunk.length; i++) {
        const k = Math.floor((at + i) / PER_PEAK);
        if (k >= peaks.length) break;
        const v = Math.abs(chunk[i]);
        if (v > peaks[k]) peaks[k] = v;
      }
      at += chunk.length;
      if (performance.now() - last > POST_EVERY) {
        last = performance.now();
        const copy = peaks.slice();
        self.postMessage({ id, peaks: copy, done: false } satisfies FromWave, [copy.buffer]);
      }
    }
    if (id !== current) return;
    const elapsed = (performance.now() - started) / 1000;
    if (!pcm) {
      self.postMessage({ id, peaks, done: true, elapsed } satisfies FromWave, [peaks.buffer]);
    } else if (pcm.buffer instanceof SharedArrayBuffer) {
      self.postMessage({ id, peaks, done: true, pcm: pcm.subarray(0, at), elapsed } satisfies FromWave, [peaks.buffer]);
    } else {
      // Not shared: hand the buffer over, trimmed to what was read.
      const out = at === pcm.length ? pcm : pcm.slice(0, at);
      self.postMessage({ id, peaks, done: true, pcm: out, elapsed } satisfies FromWave, [peaks.buffer, out.buffer as ArrayBuffer]);
    }
  } catch {
    // Not readable here (a codec only the browser's media stack plays): transcription draws it instead.
    if (id === current) self.postMessage({ id, error: true } satisfies FromWave);
  } finally {
    input.dispose();
  }
}

self.onmessage = (ev: MessageEvent<ToWave>) => {
  const m = ev.data;
  if (m.type === "stop") {
    current = 0;
    return;
  }
  current = m.id;
  queue = queue.then(() => read(m.id, m.file));
};
