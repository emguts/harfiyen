// Splitting and merging subtitle lines by hand: words marked `cue` start a line.

import type { Word } from "../engine";
import { buildCues, importedCues, SUBTITLE_RULES } from "./cues";

/**
 * The second row of a subtitle starts at words[index] (a break placed by hand), or no longer does.
 * A subtitle has one such break: setting it takes any other one in the same subtitle off. Nothing
 * changes at a subtitle's first word, which already starts a row.
 */
export function toggleBreak(words: Word[], index: number): Word[] {
  const cue = (importedCues(words) ?? buildCues(words)).find((c) => index >= c.first && index < c.first + c.words.length);
  if (!cue || index === cue.first) return words;
  const out = words.slice();
  const on = !words[index].br;
  for (let i = cue.first + 1; i < cue.first + cue.words.length; i++) {
    if (out[i].br) {
      const { br: _br, ...rest } = out[i];
      out[i] = rest;
    }
  }
  if (on) out[index] = { ...out[index], br: true };
  return out;
}

/** Pins the automatic lines (as exported) as `cue` marks, so single lines can then change. */
export function materializeLines(words: Word[]): Word[] {
  if (words.some((w) => w.cue)) return words;
  const out = words.slice();
  for (const c of buildCues(words, SUBTITLE_RULES)) out[c.first] = { ...out[c.first], cue: true };
  return out;
}

/** A new line starts at words[index]. */
export function splitAt(words: Word[], index: number): Word[] {
  if (index <= 0 || index >= words.length) return words;
  const m = materializeLines(words);
  if (m[index].cue) return m;
  const out = m.slice();
  out[index] = { ...out[index], cue: true };
  return out;
}

/** The line starting at `lineFirst` joins the next one (not across speakers). */
export function mergeWithNext(words: Word[], lineFirst: number): Word[] {
  const m = materializeLines(words);
  let next = -1;
  for (let i = lineFirst + 1; i < m.length; i++) {
    if (m[i].cue) {
      next = i;
      break;
    }
  }
  if (next < 0 || m[next - 1].speaker !== m[next].speaker) return words;
  const out = m.slice();
  const { cue: _cue, ...rest } = out[next];
  out[next] = rest;
  return out;
}

/**
 * The line ending just before words[index] runs on into the one starting there (not across speakers).
 * Takes the boundary, not a line, so it holds whatever grouping the caller shows.
 */
export function joinAt(words: Word[], index: number): Word[] {
  if (index <= 0 || index >= words.length) return words;
  const m = materializeLines(words);
  if (!m[index].cue || m[index - 1].speaker !== m[index].speaker) return words;
  const out = m.slice();
  const { cue: _cue, ...rest } = out[index];
  out[index] = rest;
  return out;
}

/** Back to automatic lines, and their rows broken automatically too. */
export function resetLines(words: Word[]): Word[] {
  if (!words.some((w) => w.cue || w.br)) return words;
  return words.map((w) => {
    if (!w.cue && !w.br) return w;
    const { cue: _cue, br: _br, ...rest } = w;
    return rest;
  });
}
