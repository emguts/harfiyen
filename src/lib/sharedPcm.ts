import type { Pcm16 } from "../worker/pcm";

// The open file's audio, decoded once by the waveform worker (src/worker/wave.worker.ts) and
// handed to transcription and speaker diarization so they need not decode the file again.
// One file at a time: a 1 h file is ~115 MB here.

let slot: { file: File; pcm: Pcm16 } | null = null;

/** Keep `pcm` as `file`'s audio (16 kHz mono); null forgets it. */
export function setSharedPcm(file: File | null, pcm: Pcm16 | null) {
  slot = file && pcm ? { file, pcm } : null;
}

/** `file`'s whole audio, if it has been decoded already. */
export function sharedPcm(file: File | null | undefined): Pcm16 | null {
  return file && slot?.file === file ? slot.pcm : null;
}
