// Hand edits to word times: a line or a single word moved or stretched, or the
// whole transcript shifted. Words keep their order: an edit is held between the
// words around it rather than pushing them. A neighbour that touches the edited
// words (most transcribed words end where the next begins) shares the boundary:
// it follows the edit, down to MIN_SPAN of its own.
//
// Adapted from emguts/harfiyen (sarki-ozellikleri branch).

import type { Word } from "../engine";

/** Shortest time a word or a line is given, seconds. */
export const MIN_SPAN = 0.05;

/** Neighbours closer than this share their boundary. */
const TOUCH = 0.01;

const round = (t: number) => Math.round(t * 1000) / 1000;

/**
 * Where words first..first+count-1 may lie: after the word before, before the
 * word after. A touching neighbour gives way down to MIN_SPAN (`joinPrev`,
 * `joinNext`: it moves with the edit), unless `join` is false: then it stays,
 * and the edit only trims or moves into free time.
 */
export function room(words: Word[], first: number, count: number, join = true) {
  const prev = words[first - 1];
  const next = words[first + count];
  const s = words[first].start;
  const e = words[first + count - 1].end;
  const joinPrev = join && !!prev && s - prev.end < TOUCH;
  const joinNext = join && !!next && next.start - e < TOUCH;
  const lo = !prev ? 0 : joinPrev ? Math.min(s, prev.start + MIN_SPAN) : Math.min(s, prev.end);
  const hi = !next ? Infinity : joinNext ? Math.max(e, next.end - MIN_SPAN) : Math.max(e, next.start);
  return { lo, hi, joinPrev, joinNext };
}

/**
 * Words first..first+count-1 placed in start..end: their times are scaled
 * from the old span to the new one, so the gaps between them keep their
 * proportions. The span is held between the neighbouring words.
 */
export function retime(words: Word[], first: number, count: number, start: number, end: number, join = true): Word[] {
  if (count <= 0) return words;
  const { lo, hi, joinPrev, joinNext } = room(words, first, count, join);
  let s = Math.max(lo, start);
  let e = Math.min(hi, end);
  if (e - s < MIN_SPAN) {
    // Too tight: keep the length asked for as far as the room allows.
    s = Math.max(lo, Math.min(s, hi - MIN_SPAN));
    e = Math.min(hi, s + Math.max(MIN_SPAN, end - start));
  }
  const old0 = words[first].start;
  const old1 = Math.max(words[first + count - 1].end, old0 + 1e-6);
  const k = (e - s) / (old1 - old0);
  const at = (t: number) => round(s + (t - old0) * k);
  const out = words.slice();
  for (let i = first; i < first + count; i++) {
    const w = words[i];
    out[i] = { ...w, start: at(w.start), end: Math.max(at(w.start), at(w.end)) };
  }
  if (joinPrev) out[first - 1] = { ...words[first - 1], end: out[first].start };
  if (joinNext) out[first + count] = { ...words[first + count], start: out[first + count - 1].end };
  return out;
}

/** The words lying within start..end (a caption block's times): their index range, or null for none. */
export function spanAt(words: Word[], start: number, end: number): { first: number; count: number } | null {
  let first = -1;
  let last = -1;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.start >= start - 0.001 && w.end <= end + 0.001) {
      if (first < 0) first = i;
      last = i;
    }
  }
  return first < 0 ? null : { first, count: last - first + 1 };
}

/** Words first..first+count-1 moved by `seconds` without changing length, as far as the neighbours allow. */
export function shiftSpan(words: Word[], first: number, count: number, seconds: number, join = true): Word[] {
  if (count <= 0) return words;
  const { lo, hi } = room(words, first, count, join);
  const s = words[first].start;
  const e = words[first + count - 1].end;
  const d = Math.min(Math.max(seconds, lo - s), hi - e);
  return retime(words, first, count, s + d, e + d, join);
}

/**
 * Words first..first+count-1 (a caption) moved by `seconds` without changing length. A neighbouring
 * word it moves onto gives way: the one before ends where the caption now starts, the one after starts
 * where it now ends, each kept at least MIN_SPAN long (the move stops there). A neighbour it moves away
 * from stays where it is.
 */
export function moveSpan(words: Word[], first: number, count: number, seconds: number): Word[] {
  if (count <= 0 || !seconds) return words;
  const prev = words[first - 1];
  const next = words[first + count];
  const s = words[first].start;
  const e = words[first + count - 1].end;
  const lo = prev ? Math.min(s, prev.start + MIN_SPAN) : 0;
  const hi = next ? Math.max(e, next.end - MIN_SPAN) : Infinity;
  const d = Math.min(Math.max(seconds, lo - s), hi - e);
  if (!d) return words;
  const out = words.slice();
  for (let i = first; i < first + count; i++) {
    const w = words[i];
    out[i] = { ...w, start: round(w.start + d), end: round(w.end + d) };
  }
  const ns = out[first].start;
  const ne = out[first + count - 1].end;
  if (prev && prev.end > ns) out[first - 1] = { ...prev, end: ns };
  if (next && next.start < ne) out[first + count] = { ...next, start: ne };
  return out;
}

/** Every word moved by `seconds`; nothing goes before 0. */
export function shiftAll(words: Word[], seconds: number): Word[] {
  const d = Math.max(seconds, -(words[0]?.start ?? 0));
  return words.map((w) => ({ ...w, start: round(w.start + d), end: round(w.end + d) }));
}

/**
 * Every start and end on the video's frame grid (nearest multiple of 1/fps). A word stays at least one
 * frame long and never starts before the word before it. Untouched words keep identity.
 */
export function snapToFrames(words: Word[], fps: number): Word[] {
  if (!(fps > 0)) return words;
  let prev = 0;
  let changed = false;
  const out = words.map((w) => {
    const s = Math.max(Math.round(w.start * fps), prev);
    const e = Math.max(Math.round(w.end * fps), s + 1);
    prev = s;
    const start = round(s / fps);
    const end = round(e / fps);
    if (start === w.start && end === w.end) return w;
    changed = true;
    return { ...w, start, end };
  });
  return changed ? out : words;
}

/** How many starts and ends are more than 1 ms off the frame grid. */
export function offFrame(words: Word[], fps: number): number {
  if (!(fps > 0)) return 0;
  const off = (t: number) => Math.abs(t * fps - Math.round(t * fps)) / fps > 0.001;
  return words.reduce((n, w) => n + (off(w.start) ? 1 : 0) + (off(w.end) ? 1 : 0), 0);
}

/** "1:02.35"; minutes only when needed: "2.35". */
export function formatTime(t: number): string {
  const cs = Math.round(Math.max(0, t) * 100);
  const m = Math.floor(cs / 6000);
  const s = (cs % 6000) / 100;
  const sec = s.toFixed(2).padStart(5, "0");
  return m ? `${m}:${sec}` : s.toFixed(2);
}

/** "1:02.35", "62.35", "62,35" or "1:02" as seconds; NaN if it is not a time. */
export function parseTime(text: string): number {
  const m = text.trim().replace(",", ".").match(/^(?:(\d+):)?(\d+(?:\.\d*)?)$/);
  if (!m) return NaN;
  return (m[1] ? +m[1] * 60 : 0) + +m[2];
}
