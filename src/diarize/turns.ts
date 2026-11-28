// Speaker turns as time ranges. Apart from index.ts so the app's main
// chunk (lib/speakers.ts) does not take in the whole diarizer for them.

import type { Word } from "../engine";

export interface Turn {
  start: number;
  end: number;
  speaker: number;
}

/** Runs of words by one speaker, as time ranges. */
export function turnsOf(words: Word[], labels: number[]): Turn[] {
  const out: Turn[] = [];
  words.forEach((w, i) => {
    const last = out.at(-1);
    if (last && last.speaker === labels[i]) last.end = w.end;
    else out.push({ start: w.start, end: w.end, speaker: labels[i] });
  });
  return out;
}
