// A pasted text timed from a transcription of the same audio: song lyrics, a
// speech's script, a poem read aloud. The transcript mishears words, but where
// it hears them is mostly right: the text's words are matched to the
// transcribed ones (global alignment, words compared by spelling), a matched
// word takes the time of the word it matched, and the words in between share
// the time around them. With `lines`, each line of the text becomes a caption
// line.
//
// Adapted from emguts/harfiyen (sarki-ozellikleri branch, src/lib/lyrics.ts).

import type { Word } from "../engine";
import { buildCues, importedCues, READING_RULES, type Cue } from "./cues";

/** Cost of a text word with no transcribed word, and of a transcribed word with no text word. */
const GAP_TEXT = 0.5;
const GAP_HEARD = 0.5;
/** Spellings less alike than this are different words. */
const MIN_SIM = 0.5;
/** Seconds an unmatched word gets: a base plus a little per letter. */
const WORD_BASE = 0.22;
const WORD_PER_CHAR = 0.05;
/** No one says or sings words faster than this, seconds per word. */
const MIN_WORD = 0.15;
/** Single heard word longer than this likely swallowed a silence across a missed section. */
const MAX_HEARD_WORD_SEC = 10.0;
const CLAMP_STRETCHED_SEC = 4.0;
/** Anchors in the same line/sentence farther apart than this jumped across a missed section. */
const MAX_INTRA_GROUP_GAP_SEC = 10.0;
/** Minimum usable cue duration when neighbor gap room exists. */
const MIN_CUE_SEC = 0.5;
const TARGET_CUE_FLOOR_SEC = 0.65;
const TARGET_CUE_CEIL_SEC = 1.2;
const MIN_REPAIR_GAP_SEC = 0.085;
const ZERO_CUE_SEC = 0.05;
/** Inter-cue silence threshold for caller diagnostic warnings. */
export const LARGE_GAP_WARN_SEC = 12.0;
/**
 * Long texts are matched this many words at a time, each block against the
 * transcript from where the one before it ended: a one-hour talk would
 * otherwise compare every word with every word.
 */
const BLOCK = 400;

/**
 * Lines of the text, as words. Blank lines, section tags such as "[Nakarat]"
 * or "(x2)" on a line of their own, and music notes are skipped.
 */
export function textLines(text: string): string[][] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^[[(].*[\])]$/.test(l))
    .map((l) => l.split(/\s+/).filter((w) => w && !/^[-–—♪♫]+$/.test(w)))
    .filter((ws) => ws.length > 0);
}

/** Short lines (lyrics, a poem) are caption lines; paragraphs are not. */
export function looksLined(text: string): boolean {
  const lines = textLines(text);
  if (lines.length < 2) return false;
  return lines.reduce((n, l) => n + l.length, 0) / lines.length <= 12;
}

/** Letters and digits only, lower case, without accents; Turkish dotless i is i. */
export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]/gu, "");

// Two rows reused by every editDistance call; they grow with the longest word seen.
let rowA = new Int32Array(64);
let rowB = new Int32Array(64);

/** Levenshtein distance; once every way through is past `limit`, stops and returns limit + 1. */
function editDistance(a: string, b: string, limit = Infinity) {
  if (rowA.length <= b.length) {
    rowA = new Int32Array(b.length * 2 + 1);
    rowB = new Int32Array(b.length * 2 + 1);
  }
  let prev = rowA;
  let cur = rowB;
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let low = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const sub = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, sub);
      cur[j] = v;
      if (v < low) low = v;
    }
    if (low > limit) return limit + 1;
    const t = prev;
    prev = cur;
    cur = t;
  }
  return prev[b.length];
}

/** 1 for the same spelling, 0 for nothing in common. */
export function similarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  return 1 - editDistance(a, b) / Math.max(a.length, b.length);
}

/** similarity(a, b), or 0 when it is below `min` (worked out only as far as needed to know). */
function similarityAtLeast(a: string, b: string, min: number) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const len = Math.max(a.length, b.length);
  const d = editDistance(a, b, Math.floor((1 - min) * len));
  const s = 1 - d / len;
  return s >= min ? s : 0;
}

/**
 * For each text word, the index of the transcribed word it matched, or -1.
 * Words are normalized. Transcribed words before the first and after the
 * last text word are free to skip (talk, an intro, Whisper repeating itself
 * at the end).
 */
function matchNormalized(a: string[], b: string[]): number[] {
  const N = a.length;
  const M = b.length;
  const W = M + 1;
  // Speech says the same words again and again: each pair of distinct spellings is compared once.
  const ids = new Map<string, number>();
  const idOf = (w: string) => {
    let id = ids.get(w);
    if (id === undefined) ids.set(w, (id = ids.size));
    return id;
  };
  const ai = a.map(idOf);
  const bi = b.map(idOf);
  const seen = new Map<number, number>();
  const sim = (x: number, y: number) => {
    const sx = a[x];
    const sy = b[y];
    // Lengths this far apart cannot reach MIN_SIM.
    if (Math.min(sx.length, sy.length) < MIN_SIM * Math.max(sx.length, sy.length)) return 0;
    const key = ai[x] * ids.size + bi[y];
    let v = seen.get(key);
    if (v === undefined) seen.set(key, (v = similarityAtLeast(sx, sy, MIN_SIM)));
    return v;
  };
  const score = new Float32Array((N + 1) * W);
  // 0: match, 1: text word unmatched (up), 2: transcribed word skipped (left).
  const move = new Uint8Array((N + 1) * W);
  for (let j = 1; j <= M; j++) move[j] = 2; // Free leading skips: score stays 0.
  for (let i = 1; i <= N; i++) {
    score[i * W] = -GAP_TEXT * i;
    move[i * W] = 1;
    for (let j = 1; j <= M; j++) {
      // Words spelled too differently never match: a part in another language
      // must not claim lines just because skipping costs more.
      const s = sim(i - 1, j - 1);
      const diag = s >= MIN_SIM ? score[(i - 1) * W + j - 1] + 2 * s - 1 : -Infinity;
      const up = score[(i - 1) * W + j] - GAP_TEXT;
      const left = score[i * W + j - 1] - GAP_HEARD;
      let best = diag;
      let m = 0;
      if (up > best) {
        best = up;
        m = 1;
      }
      if (left > best) {
        best = left;
        m = 2;
      }
      score[i * W + j] = best;
      move[i * W + j] = m;
    }
  }
  // Free trailing skips: end wherever the last row scores best.
  let j = 0;
  for (let k = 1; k <= M; k++) if (score[N * W + k] > score[N * W + j]) j = k;
  const out = new Array<number>(N).fill(-1);
  let i = N;
  while (i > 0) {
    const m = j > 0 ? move[i * W + j] : 1;
    if (m === 0) out[--i] = --j;
    else if (m === 1) i--;
    else j--;
  }
  return out;
}

/**
 * For each text word, the index of the transcribed word it matched, or -1.
 * The first block is looked for in the whole transcript (the text may start
 * after a long intro); each later one from where the one before it ended.
 */
export function matchWords(text: string[], heard: string[]): number[] {
  const a = text.map(normalize);
  const b = heard.map(normalize);
  const out: number[] = [];
  let from = 0;
  for (let k = 0; k < a.length; k += BLOCK) {
    const part = a.slice(k, k + BLOCK);
    const to = k === 0 ? b.length : Math.min(b.length, from + 2 * part.length + 200);
    const m = matchNormalized(part, b.slice(from, to));
    let last = -1;
    for (const j of m) {
      out.push(j < 0 ? -1 : j + from);
      if (j >= 0) last = j + from;
    }
    if (last >= 0) from = last + 1;
  }
  return out;
}

const length = (w: string) => WORD_BASE + WORD_PER_CHAR * normalize(w).length;

/**
 * Drops matches that would squeeze the text words between them into too
 * little time: short common words ("ve", "bir") match anywhere, and a few
 * heard in an intro can pull lines from all over the song into one second.
 * Keeps the chain of matches with the most weight (longer, closer spellings
 * weigh more) in which the words between every two matches fit. In place.
 */
export function keepPlausible(match: number[], text: string[], heard: Word[]) {
  const at = match.flatMap((j, i) => (j >= 0 ? [i] : []));
  const weight = at.map((i) => {
    const a = normalize(text[i]);
    return similarity(a, normalize(heard[match[i]].text)) * Math.min(a.length, 8);
  });
  const fits = (p: number, q: number) =>
    heard[match[q]].start - heard[match[p]].end >= (q - p - 1) * MIN_WORD - 1e-9;
  const best = new Float64Array(at.length);
  const from = new Int32Array(at.length).fill(-1);
  for (let b = 0; b < at.length; b++) {
    // A chain may start here only if the words before it fit before it.
    best[b] = heard[match[at[b]]].start >= at[b] * MIN_WORD ? weight[b] : -Infinity;
    for (let a = 0; a < b; a++) {
      if (best[a] + weight[b] > best[b] && fits(at[a], at[b])) {
        best[b] = best[a] + weight[b];
        from[b] = a;
      }
    }
  }
  let end = -1;
  for (let b = 0; b < at.length; b++) if (best[b] > -Infinity && (end < 0 || best[b] > best[end])) end = b;
  const keep = new Set<number>();
  for (let b = end; b >= 0; b = from[b]) keep.add(at[b]);
  for (const i of at) if (!keep.has(i)) match[i] = -1;
}

interface Parsed {
  words: string[];
  /** Per word, the line (or, without lines, the sentence) it belongs to. */
  groupOf: number[];
  /** Words that start a caption line. */
  firsts: Set<number>;
}

/**
 * The units a text is timed by hand in: its lines with `lines`, else its
 * sentences (a paragraph's lines mean nothing). One tap starts each.
 */
export function textUnits(text: string, lines: boolean): string[][] {
  const p = parse(text, lines);
  const units: string[][] = [];
  p.words.forEach((w, i) => (units[p.groupOf[i]] ??= []).push(w));
  return units;
}

function parse(text: string, lines: boolean): Parsed {
  const ls = textLines(text);
  const words = ls.flat();
  if (!words.length) throw new Error("Yapıştırılan metinde kelime bulunamadı.");
  const firsts = new Set<number>();
  if (lines) ls.reduce((at, l) => (firsts.add(at), at + l.length), 0);
  // Without lines, unheard words keep to their sentence instead.
  let group = 0;
  const groupOf = lines
    ? ls.flatMap((l, n) => l.map(() => n))
    : words.map((_, i) => (i > 0 && /[.?!…]["'”’)]*$/.test(words[i - 1]) ? ++group : group));
  return { words, groupOf, firsts };
}

/**
 * Times for the words that have none (NaN), from the ones around them. Nothing
 * says where unheard words were said, and a gap may hold a part not in the
 * text (another language, an instrumental), so they are not spread over it:
 * the words of the next timed word's line go just before it, the rest follow
 * the previous timed word at speaking pace or, at the start, `startAt`.
 */
function fill(out: Word[], p: Parsed, startAt: number) {
  const need = (ns: number[]) => ns.reduce((s, n) => s + length(p.words[n]), 0);
  let i = 0;
  while (i < out.length) {
    if (!isNaN(out[i].start)) {
      i++;
      continue;
    }
    let k = i;
    while (k < out.length && isNaN(out[k].start)) k++;
    const prev = i > 0 ? out[i - 1] : null;
    const next = k < out.length ? out[k] : null;
    const run = Array.from({ length: k - i }, (_, n) => i + n);
    const total = need(run);
    const before = next ? run.filter((n) => p.groupOf[n] === p.groupOf[k]) : [];
    const after = run.filter((n) => !before.includes(n));
    const from = prev ? prev.end : Math.max(0, Math.min(startAt, (next?.start ?? 0) - total));
    const to = next ? next.start : from + total;
    const room = Math.max(0, to - from);
    const scale = total > room ? room / total : 1;
    const place = (ns: number[], at: number) => {
      let t = at;
      for (const n of ns) {
        const d = length(p.words[n]) * scale;
        Object.assign(out[n], { start: t, end: t + d });
        t += d;
      }
    };
    place(after, from);
    place(before, to - need(before) * scale);
    i = k;
  }
  // Times only go forward, and a word never ends before it starts.
  let last = 0;
  for (const w of out) {
    w.start = Math.max(w.start, last);
    w.end = Math.max(w.end, w.start);
    last = w.start;
  }
}

/** Diagnostic warning emitted during text alignment or cue timing repair. */
export interface AlignWarning {
  kind: "zero_repaired" | "short_repaired" | "zero_unrepaired" | "stretched_clamped" | "intra_line_jump" | "large_gap";
  /** 1-based cue/line number where applicable. */
  line?: number;
  start: number;
  end: number;
  message: string;
}

/** Timed text words, and which of them got their time from a matched word. */
export interface TextTiming {
  words: Word[];
  anchored: boolean[];
  warnings?: AlignWarning[];
}

/**
 * The text as timed words: matched words take their transcribed word's time,
 * the others are laid out next to the matched words around them (with their
 * own line's matched word where there is one) and squeezed in when the gap is
 * short. With `lines`, the first word of each line starts a caption line.
 */
/** The text's words, untimed (NaN), the first of each line marked when `lines`. */
const blank = (p: Parsed): Word[] =>
  p.words.map((t, i) => (p.firsts.has(i) ? { text: t, start: NaN, end: NaN, cue: true } : { text: t, start: NaN, end: NaN }));

/** Text words `idx` take the times of the transcribed words they match. */
function timesFromHeard(p: Parsed, idx: number[], heard: Word[], out: Word[], anchored: boolean[]) {
  const text = idx.map((i) => p.words[i]);
  const match = matchWords(
    text,
    heard.map((w) => w.text),
  );
  keepPlausible(match, text, heard);
  match.forEach((j, n) => {
    if (j < 0) return;
    Object.assign(out[idx[n]], { start: heard[j].start, end: heard[j].end });
    anchored[idx[n]] = true;
  });
}

function cueRanges(words: Word[]): { first: number; last: number }[] {
  if (!words.length) return [];
  if (words.some((w) => w.cue)) {
    const out: { first: number; last: number }[] = [];
    for (let i = 0; i < words.length; i++) {
      if (i === 0 || words[i].cue) out.push({ first: i, last: i });
      else out[out.length - 1].last = i;
    }
    return out;
  }
  return buildCues(words).map((c) => ({ first: c.first, last: c.first + c.words.length - 1 }));
}

function distributeWords(words: Word[], first: number, last: number, start: number, end: number) {
  const count = last - first + 1;
  if (count <= 0) return;
  const origSpan = words[last].end - words[first].start;
  if (origSpan >= ZERO_CUE_SEC) {
    if (start < words[first].start) words[first].start = start;
    if (end > words[last].end) words[last].end = end;
    for (let i = first; i <= last; i++) {
      words[i].start = Math.max(start, Math.min(end, words[i].start));
      words[i].end = Math.max(words[i].start, Math.min(end, words[i].end));
    }
    return;
  }
  const weights = Array.from({ length: count }, (_, k) => [...words[first + k].text].length + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  let cur = start;
  let acc = 0;
  for (let k = 0; k < count; k++) {
    acc += weights[k];
    const wEnd = k === count - 1 ? end : start + ((end - start) * acc) / total;
    words[first + k].start = cur;
    words[first + k].end = wEnd;
    cur = wEnd;
  }
}

function clampStretchedWords(p: Parsed, out: Word[], anchored: boolean[], warnings: AlignWarning[]) {
  for (let i = 0; i < out.length; i++) {
    if (!anchored[i]) continue;
    const dur = out[i].end - out[i].start;
    if (dur <= MAX_HEARD_WORD_SEC) continue;
    const g = p.groupOf[i];
    const hasPrevInGroup = i > 0 && p.groupOf[i - 1] === g && anchored[i - 1];
    const hasNextInGroup = i + 1 < out.length && p.groupOf[i + 1] === g && anchored[i + 1];
    const origStart = out[i].start;
    const origEnd = out[i].end;
    if (hasNextInGroup && !hasPrevInGroup) {
      out[i].start = Math.max(origStart, origEnd - CLAMP_STRETCHED_SEC);
    } else {
      out[i].end = origStart + CLAMP_STRETCHED_SEC;
    }
    warnings.push({
      kind: "stretched_clamped",
      line: g + 1,
      start: origStart,
      end: origEnd,
      message: `Satır ${g + 1} ("${out[i].text}") ${dur.toFixed(1)} sn uzadığı için ${CLAMP_STRETCHED_SEC.toFixed(1)} sn ile sınırlandı.`,
    });
  }
}

function breakIntraGroupJumps(p: Parsed, out: Word[], anchored: boolean[], warnings: AlignWarning[]) {
  const byGroup = new Map<number, number[]>();
  for (let i = 0; i < out.length; i++) {
    let arr = byGroup.get(p.groupOf[i]);
    if (!arr) byGroup.set(p.groupOf[i], (arr = []));
    arr.push(i);
  }
  for (const [g, idxs] of byGroup) {
    while (true) {
      const anchors = idxs.filter((i) => anchored[i]);
      if (anchors.length < 2) break;
      let maxGap = 0;
      let splitAt = -1;
      for (let r = 0; r < anchors.length - 1; r++) {
        const gap = out[anchors[r + 1]].start - out[anchors[r]].end;
        if (gap > maxGap) {
          maxGap = gap;
          splitAt = r;
        }
      }
      if (maxGap <= MAX_INTRA_GROUP_GAP_SEC || splitAt < 0) break;
      const left = anchors.slice(0, splitAt + 1);
      const right = anchors.slice(splitAt + 1);
      let drop: number[];
      if (left.length !== right.length) {
        drop = left.length < right.length ? left : right;
      } else {
        let prevAnchor = -1;
        for (let k = idxs[0] - 1; k >= 0; k--) {
          if (anchored[k]) {
            prevAnchor = k;
            break;
          }
        }
        let nextAnchor = -1;
        for (let k = idxs[idxs.length - 1] + 1; k < out.length; k++) {
          if (anchored[k]) {
            nextAnchor = k;
            break;
          }
        }
        const leftDist = prevAnchor >= 0 ? Math.max(0, out[left[0]].start - out[prevAnchor].end) : Infinity;
        const rightDist = nextAnchor >= 0 ? Math.max(0, out[nextAnchor].start - out[right[right.length - 1]].end) : Infinity;
        drop = leftDist <= rightDist ? right : left;
      }
      const jumpStart = out[anchors[splitAt]].end;
      const jumpEnd = out[anchors[splitAt + 1]].start;
      for (const u of drop) {
        anchored[u] = false;
        out[u].start = NaN;
        out[u].end = NaN;
      }
      warnings.push({
        kind: "intra_line_jump",
        line: g + 1,
        start: jumpStart,
        end: jumpEnd,
        message: `Satır ${g + 1} içinde ${maxGap.toFixed(1)} sn'lik kopuk eşleşme düzeltildi.`,
      });
    }
  }
}

/**
 * Repairs collapsed (0.0s) or ultra-short (<0.5s) cues/clusters using free neighbor gap room,
 * and clamps any remaining single word stretched past MAX_HEARD_WORD_SEC.
 */
function repairCues(out: Word[], warnings: AlignWarning[], allowLastExtend = true) {
  const ranges = cueRanges(out);
  for (let r = 0; r < ranges.length; r++) {
    const { first, last } = ranges[r];
    for (let i = first; i <= last; i++) {
      const dur = out[i].end - out[i].start;
      if (dur > MAX_HEARD_WORD_SEC) {
        const origStart = out[i].start;
        const origEnd = out[i].end;
        out[i].end = origStart + CLAMP_STRETCHED_SEC;
        warnings.push({
          kind: "stretched_clamped",
          line: r + 1,
          start: origStart,
          end: origEnd,
          message: `Satır ${r + 1} ("${out[i].text}") ${dur.toFixed(1)} sn uzadığı için ${CLAMP_STRETCHED_SEC.toFixed(1)} sn ile sınırlandı.`,
        });
      }
    }
  }

  let r = 0;
  while (r < ranges.length) {
    const cueDur = (k: number) => out[ranges[k].last].end - out[ranges[k].first].start;
    if (cueDur(r) >= MIN_CUE_SEC - 1e-6) {
      r++;
      continue;
    }
    const lo = r;
    let hi = r;
    while (
      hi + 1 < ranges.length &&
      cueDur(hi + 1) < MIN_CUE_SEC - 1e-6 &&
      out[ranges[hi + 1].first].start - out[ranges[hi].last].end < 0.05
    ) {
      hi++;
    }
    if (!allowLastExtend && ranges.length === 1 && lo === 0 && hi === 0) {
      r = hi + 1;
      continue;
    }
    const origDurs = Array.from({ length: hi - lo + 1 }, (_, k) => cueDur(lo + k));
    const curStart = out[ranges[lo].first].start;
    const curEnd = out[ranges[hi].last].end;
    const curSpan = Math.max(0, curEnd - curStart);
    const prevEnd = lo > 0 ? out[ranges[lo - 1].last].end : 0;
    const nextStart = hi + 1 < ranges.length ? out[ranges[hi + 1].first].start : Infinity;
    const wants = Array.from({ length: hi - lo + 1 }, (_, k) => {
      const { first, last } = ranges[lo + k];
      let need = 0;
      for (let i = first; i <= last; i++) need += length(out[i].text);
      return Math.max(origDurs[k], Math.min(TARGET_CUE_CEIL_SEC, Math.max(TARGET_CUE_FLOOR_SEC, need)));
    });
    const wantTotal = wants.reduce((a, b) => a + b, 0);
    const extra = Math.max(0, wantTotal - curSpan);

    const rawAfter = nextStart < Infinity ? Math.max(0, nextStart - curEnd) : Infinity;
    const roomAfter =
      rawAfter === Infinity
        ? Infinity
        : rawAfter > MIN_REPAIR_GAP_SEC
          ? rawAfter - MIN_REPAIR_GAP_SEC
          : curSpan < ZERO_CUE_SEC
            ? rawAfter
            : 0;
    const rawBefore = Math.max(0, curStart - prevEnd);
    const roomBefore =
      lo === 0
        ? rawBefore
        : rawBefore > MIN_REPAIR_GAP_SEC
          ? rawBefore - MIN_REPAIR_GAP_SEC
          : curSpan < ZERO_CUE_SEC
            ? rawBefore
            : 0;

    const takeAfter = Math.min(extra, roomAfter);
    const takeBefore = Math.min(extra - takeAfter, roomBefore);
    let newStart = curStart - takeBefore;
    let newEnd = curEnd + takeAfter;

    // Last resort for completely collapsed 0.0s cues boxed in by long touching neighbours.
    if (newEnd - newStart < ZERO_CUE_SEC) {
      if (lo > 0) {
        const prevRange = ranges[lo - 1];
        const prevDur = out[prevRange.last].end - out[prevRange.first].start;
        if (prevDur > 1.2) {
          const borrow = Math.min(0.3, prevDur - 0.9);
          newStart -= borrow;
          out[prevRange.last].end = Math.min(out[prevRange.last].end, newStart);
          for (let i = prevRange.last; i >= prevRange.first; i--) {
            out[i].end = Math.min(out[i].end, newStart);
            out[i].start = Math.min(out[i].start, out[i].end);
          }
        }
      }
      if (newEnd - newStart < ZERO_CUE_SEC && hi + 1 < ranges.length) {
        const nextRange = ranges[hi + 1];
        const nextDur = out[nextRange.last].end - out[nextRange.first].start;
        if (nextDur > 1.2) {
          const borrow = Math.min(0.3, nextDur - 0.9);
          newEnd += borrow;
          for (let i = nextRange.first; i <= nextRange.last; i++) {
            out[i].start = Math.max(out[i].start, newEnd);
            out[i].end = Math.max(out[i].end, out[i].start);
          }
        }
      }
    }

    if (newEnd - newStart > curSpan + 1e-6) {
      const span = newEnd - newStart;
      if (lo === hi && curSpan >= ZERO_CUE_SEC) {
        distributeWords(out, ranges[lo].first, ranges[lo].last, newStart, newEnd);
      } else {
        const count = hi - lo + 1;
        const innerGap = count > 1 && span >= wantTotal + (count - 1) * MIN_REPAIR_GAP_SEC ? MIN_REPAIR_GAP_SEC : 0;
        const usable = span - innerGap * (count - 1);
        let cursor = newStart;
        for (let k = 0; k < count; k++) {
          const durK = (usable * wants[k]) / wantTotal;
          const cStart = cursor;
          const cEnd = k === count - 1 ? newEnd : cursor + durK;
          distributeWords(out, ranges[lo + k].first, ranges[lo + k].last, cStart, cEnd);
          cursor = cEnd + innerGap;
        }
      }
      const hadZero = origDurs.some((d) => d < ZERO_CUE_SEC);
      warnings.push({
        kind: hadZero ? "zero_repaired" : "short_repaired",
        line: lo + 1,
        start: newStart,
        end: newEnd,
        message: hadZero
          ? `Satır ${lo === hi ? lo + 1 : `${lo + 1}–${hi + 1}`} sıfır/çökmüş süreden boşluğa genişletildi.`
          : `Kısa satır ${lo === hi ? lo + 1 : `${lo + 1}–${hi + 1}`} (${origDurs[0].toFixed(2)} sn) komşu boşluğa uzatıldı.`,
      });
    } else if (origDurs.some((d) => d < ZERO_CUE_SEC)) {
      warnings.push({
        kind: "zero_unrepaired",
        line: lo + 1,
        start: curStart,
        end: curEnd,
        message: `Satır ${lo === hi ? lo + 1 : `${lo + 1}–${hi + 1}`} 0.0 sn olarak kaldı (çevresinde boşluk yok); sesi kontrol edin.`,
      });
    }
    r = hi + 1;
  }
}

/** Inspects aligned or placed cues for remaining zero-duration collapses and >12s silent gaps. */
export function diagnoseCues(words: Word[], anchored?: boolean[]): AlignWarning[] {
  const warnings: AlignWarning[] = [];
  const ranges = cueRanges(words);
  for (let r = 0; r < ranges.length; r++) {
    const { first, last } = ranges[r];
    const start = words[first].start;
    const end = words[last].end;
    if (end - start < ZERO_CUE_SEC) {
      warnings.push({
        kind: "zero_unrepaired",
        line: r + 1,
        start,
        end,
        message: `Satır ${r + 1} sıfır süreli (${(end - start).toFixed(2)} sn); sesi kontrol edin.`,
      });
    }
    if (r + 1 < ranges.length) {
      const nextStart = words[ranges[r + 1].first].start;
      const gap = nextStart - end;
      if (gap > LARGE_GAP_WARN_SEC) {
        const hasMiss =
          anchored &&
          (Array.from({ length: last - first + 1 }, (_, k) => first + k).some((i) => !anchored[i]) ||
            Array.from(
              { length: ranges[r + 1].last - ranges[r + 1].first + 1 },
              (_, k) => ranges[r + 1].first + k,
            ).some((i) => !anchored[i]));
        warnings.push({
          kind: "large_gap",
          line: r + 1,
          start: end,
          end: nextStart,
          message: `Satır ${r + 1}→${r + 2} arasında ${gap.toFixed(1)} sn büyük boşluk var${hasMiss ? " (eşleşmeyen kelimeler mevcut)" : ""}; ses/vokal atlanmış olabilir.`,
        });
      }
    }
  }
  return warnings;
}

export function alignText(heard: Word[], text: string, { lines }: { lines: boolean }): TextTiming {
  const p = parse(text, lines);
  const out = blank(p);
  const anchored = p.words.map(() => false);
  const warnings: AlignWarning[] = [];
  timesFromHeard(
    p,
    p.words.map((_, i) => i),
    heard,
    out,
    anchored,
  );
  if (!anchored.some(Boolean)) throw new Error("Metin dökümle eşleşmedi; doğru dosya ve dil mi?");
  clampStretchedWords(p, out, anchored, warnings);
  breakIntraGroupJumps(p, out, anchored, warnings);
  fill(out, p, heard[0]?.start ?? 0);
  repairCues(out, warnings, true);
  for (const w of diagnoseCues(out, anchored)) {
    if (w.kind === "large_gap" || !warnings.some((x) => x.kind === w.kind && x.line === w.line)) warnings.push(w);
  }
  return { words: out, anchored, warnings };
}

/** Existing cues (lines) in a transcript, matching what the transcript/subtitle editor displays. */
export function existingCues(words: Word[]): Cue[] {
  return importedCues(words) ?? buildCues(words, READING_RULES);
}

/**
 * Places each line of `text` directly onto the time span of the corresponding existing cue (1-to-1).
 * Word timings inside each line are distributed proportionally by character length.
 * Throws if either side is empty or if the line counts do not match.
 */
export function placeByLines(
  existing: Word[],
  text: string,
  { lines = true }: { lines?: boolean } = {},
): Word[] {
  const cues = existingCues(existing);
  const lineWords = textLines(text);
  if (!lineWords.length) throw new Error("Yerleştirilecek metin boş.");
  if (!cues.length) throw new Error("Mevcut dökümde yerleştirilecek satır yok.");
  if (lineWords.length !== cues.length) {
    throw new Error(
      `Satır sayısı uyuşmuyor: mevcut ${cues.length} satır, yapıştırılan ${lineWords.length} satır.`,
    );
  }
  const out: Word[] = [];
  for (let i = 0; i < cues.length; i++) {
    const tokens = lineWords[i];
    const cueWords = cues[i].words;
    const cueStart = cueWords[0]?.start ?? 0;
    const cueEnd = Math.max(cueStart, cueWords[cueWords.length - 1]?.end ?? cueStart);
    const span = cueEnd - cueStart;
    const weights = tokens.map((w) => [...w].length + 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let cur = cueStart;
    let acc = 0;
    for (let k = 0; k < tokens.length; k++) {
      acc += weights[k];
      const end = k === tokens.length - 1 ? cueEnd : cueStart + (span * acc) / total;
      out.push({
        text: tokens[k],
        start: cur,
        end,
        ...(lines && k === 0 && { cue: true }),
      });
      cur = end;
    }
  }
  if (cues.length > 1) {
    const warnings: AlignWarning[] = [];
    repairCues(out, warnings, true);
  }
  return out;
}

/**
 * The text timed by hand: `taps[n]` is when unit n (a line, or without
 * lines a sentence; see textUnits) starts, as the user pressed a key when it
 * began. Within a unit, words take the times of the transcribed words heard
 * between its tap and the next; units after the last tap follow it at
 * speaking pace. From emguts/harfiyen.
 */
export function tapAlign(heard: Word[], text: string, taps: number[], { lines }: { lines: boolean }): TextTiming {
  const p = parse(text, lines);
  if (!taps.length) throw new Error("Hiç işaret konmadı.");
  const out = blank(p);
  const anchored = p.words.map(() => false);
  const members: number[][] = [];
  p.groupOf.forEach((g, i) => (members[g] ??= []).push(i));
  taps.slice(0, members.length).forEach((t, n) => {
    const end = taps[n + 1] ?? Infinity;
    const idx = members[n];
    timesFromHeard(
      p,
      idx,
      heard.filter((w) => w.start >= t - 0.2 && w.start < end),
      out,
      anchored,
    );
    // The tap is when the unit starts, whatever was heard.
    const f = out[idx[0]];
    const fEnd = isNaN(f.end) ? t + length(f.text) : Math.min(Math.max(f.end, t + 0.1), end);
    Object.assign(f, { start: t, end: fEnd });
    anchored[idx[0]] = true;
    // Heard words before the tap, or past the next one, do not belong to this unit.
    for (const i of idx.slice(1)) {
      if (anchored[i] && (out[i].start < t || out[i].end > end)) {
        Object.assign(out[i], { start: NaN, end: NaN });
        anchored[i] = false;
      }
    }
  });
  fill(out, p, taps[0]);
  return { words: out, anchored };
}

/** Longest stretch of audio Whisper aligns at once, seconds; a window is 30. */
const SPAN_MAX = 29;
/** Audio kept around a line's words, seconds. */
const SPAN_PAD = 1;

/**
 * Stretches of audio to time the text in ("Sesle ince ayar"), a few lines
 * each. A line with a matched word is looked for around its words; a line
 * without one anywhere between the matched words around it (at most SPAN_MAX
 * from the earlier). Without caption lines, sentences stand in for lines.
 * `first`..`last`: the text words of the span.
 */
export function planSpans(t: TextTiming, duration: number): { start: number; end: number; first: number; last: number }[] {
  const { words, anchored } = t;
  const lines: { first: number; last: number }[] = [];
  const lined = words.some((x) => x.cue);
  words.forEach((w, i) => {
    const starts = w.cue || !lines.length || (!lined && /[.?!…]["'”’)]*$/.test(words[i - 1].text));
    if (starts) lines.push({ first: i, last: i });
    else lines[lines.length - 1].last = i;
  });
  const prevTimed = (i: number) => {
    for (let k = i - 1; k >= 0; k--) if (anchored[k]) return words[k].end;
    return 0;
  };
  const nextTimed = (i: number) => {
    for (let k = i + 1; k < words.length; k++) if (anchored[k]) return words[k].start;
    return duration;
  };
  const range = (l: { first: number; last: number }) => {
    let a: number, b: number;
    const timed = anchored.slice(l.first, l.last + 1).some(Boolean);
    if (timed) {
      a = Math.max(prevTimed(l.first), words[l.first].start - SPAN_PAD);
      b = Math.min(nextTimed(l.last), words[l.last].end + SPAN_PAD);
    } else {
      a = prevTimed(l.first);
      b = Math.min(nextTimed(l.last), a + SPAN_MAX);
    }
    a = Math.max(0, a);
    b = Math.min(duration, Math.max(b, a + 0.5));
    return { a, b };
  };
  const spans: { start: number; end: number; first: number; last: number }[] = [];
  for (const l of lines) {
    const { a, b } = range(l);
    const cur = spans[spans.length - 1];
    if (cur && Math.max(cur.end, b) - Math.min(cur.start, a) <= SPAN_MAX) {
      cur.start = Math.min(cur.start, a);
      cur.end = Math.max(cur.end, b);
      cur.last = l.last;
    } else spans.push({ start: a, end: Math.min(b, a + SPAN_MAX + 1), first: l.first, last: l.last });
  }
  return spans;
}

/** Further from its evidence than this, seconds, an audio time is not trusted. */
const TRUST = 2;

/**
 * The text with the times Whisper found in the audio, span by span. A span
 * whose new times stray from the evidence it had (matched words) keeps the
 * old ones; so does a span Whisper could not align.
 */
export function applySpans(
  t: TextTiming,
  spans: { first: number; last: number }[],
  found: ({ start: number; end: number }[] | null)[],
): Word[] {
  const out = t.words.map((w) => ({ ...w }));
  spans.forEach((s, n) => {
    const times = found[n];
    if (!times || times.length !== s.last - s.first + 1) return;
    let checked = 0;
    let close = 0;
    times.forEach((x, k) => {
      const i = s.first + k;
      if (!t.anchored[i]) return;
      checked++;
      if (Math.abs(x.start - t.words[i].start) <= TRUST) close++;
    });
    if (checked && close < checked / 2) return;
    times.forEach((x, k) => Object.assign(out[s.first + k], { start: x.start, end: x.end }));
  });
  let last = 0;
  for (const w of out) {
    w.start = Math.max(w.start, last);
    w.end = Math.max(w.end, w.start);
    last = w.start;
  }
  repairCues(out, [], true);
  return out;
}
