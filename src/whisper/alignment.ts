// Word timestamps from cross-attention, following openai-whisper's
// find_alignment: the alignment heads' attention over the audio frames is
// normalised per frame, median filtered, averaged, and aligned to the tokens
// with dynamic time warping. Each encoder frame is 20 ms.

import type { Word } from "../engine/tokens";
import type { WhisperTokenizer } from "./tokenizer";

export const FRAME_SEC = 0.02;

export interface TokenAlignment {
  /** Frame index where DTW first reached each text token plus end-of-text. */
  frames: Int32Array;
  /** Standardised, median-filtered attention [tokens, framesCount] row-major (text tokens + EOT). */
  scores: Float64Array;
  /** Number of audio frames represented in `scores`. */
  framesCount: number;
}

/**
 * heads: attention of each alignment head, [rows, 1500] row-major, where row
 * r is the query at token position r of the forced sequence
 * (start-of-transcript prompt, text, end-of-text). Returns the DTW first
 * frames plus the per-token attention scores over the audio frames.
 */
export function tokenAlignment(
  heads: Float32Array[],
  rows: number,
  frames: number,
  promptLen: number,
  medianWidth: number,
): TokenAlignment {
  const F = Math.max(1, Math.min(frames, 1500));
  const avg = new Float64Array(rows * F);
  const w = new Float64Array(rows * F);
  for (const h of heads) {
    // Softmax over the frames that hold audio: renormalise the kept part.
    for (let r = 0; r < rows; r++) {
      let sum = 0;
      for (let f = 0; f < F; f++) sum += h[r * 1500 + f];
      for (let f = 0; f < F; f++) w[r * F + f] = h[r * 1500 + f] / (sum || 1);
    }
    // Standardise each frame across the tokens.
    for (let f = 0; f < F; f++) {
      let mean = 0;
      for (let r = 0; r < rows; r++) mean += w[r * F + f];
      mean /= rows;
      let v = 0;
      for (let r = 0; r < rows; r++) v += (w[r * F + f] - mean) ** 2;
      const std = Math.sqrt(v / rows) || 1;
      for (let r = 0; r < rows; r++) w[r * F + f] = (w[r * F + f] - mean) / std;
    }
    for (let r = 0; r < rows; r++) medianFilterRow(w, r * F, F, medianWidth, avg, 1 / heads.length);
  }
  // Text tokens plus end-of-text: rows promptLen-1 .. rows-2 (the query
  // before each token is the one that predicts it).
  const first = promptLen - 1;
  const n = rows - 1 - first;
  const scores = new Float64Array(n * F);
  const cost = new Float64Array(n * F);
  for (let i = 0; i < n; i++) {
    for (let f = 0; f < F; f++) {
      const s = avg[(first + i) * F + f];
      scores[i * F + f] = s;
      cost[i * F + f] = -s;
    }
  }
  return { frames: dtwFirstFrames(cost, n, F), scores, framesCount: F };
}

/**
 * heads: attention of each alignment head, [rows, 1500] row-major, where row
 * r is the query at token position r of the forced sequence
 * (start-of-transcript prompt, text, end-of-text). Returns, for every text
 * token plus the end-of-text, the frame where DTW first reached it.
 */
export function tokenFrames(
  heads: Float32Array[],
  rows: number,
  frames: number,
  promptLen: number,
  medianWidth: number,
): Int32Array {
  return tokenAlignment(heads, rows, frames, promptLen, medianWidth).frames;
}

/** Adds scale · median-filtered row (reflect padding) into out. */
function medianFilterRow(x: Float64Array, off: number, len: number, width: number, out: Float64Array, scale: number) {
  const half = width >> 1;
  const win = new Float64Array(width);
  for (let i = 0; i < len; i++) {
    for (let k = -half; k <= half; k++) {
      let j = i + k;
      if (j < 0) j = -j;
      if (j >= len) j = 2 * len - 2 - j;
      win[k + half] = x[off + Math.min(Math.max(j, 0), len - 1)];
    }
    win.sort();
    out[off + i] += win[half] * scale;
  }
}

/** DTW over cost [n, m]; for each row, the first column on the path. */
function dtwFirstFrames(x: Float64Array, n: number, m: number): Int32Array {
  const W = m + 1;
  const cost = new Float64Array((n + 1) * W).fill(Infinity);
  const trace = new Int8Array((n + 1) * W).fill(-1);
  cost[0] = 0;
  for (let j = 1; j <= m; j++) {
    for (let i = 1; i <= n; i++) {
      const c0 = cost[(i - 1) * W + j - 1];
      const c1 = cost[(i - 1) * W + j];
      const c2 = cost[i * W + j - 1];
      let c: number;
      let t: number;
      if (c0 < c1 && c0 < c2) [c, t] = [c0, 0];
      else if (c1 < c0 && c1 < c2) [c, t] = [c1, 1];
      else [c, t] = [c2, 2];
      cost[i * W + j] = x[(i - 1) * m + j - 1] + c;
      trace[i * W + j] = t;
    }
  }
  const first = new Int32Array(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    // Walking backwards, the last write per row is its first frame.
    if (i > 0 && j > 0) first[i - 1] = j - 1;
    const t = i === 0 ? 2 : j === 0 ? 1 : trace[i * W + j];
    if (t === 0) {
      i--;
      j--;
    } else if (t === 1) i--;
    else j--;
  }
  return first;
}

const OPENING = new Set([..."\"'“‘«¿([{-"]);
const SENTENCE_END = /[.!?…]["'”’»)]*$/;

export interface AlignWordsOptions {
  /** Per-token attention scores from `tokenAlignment()`, used to drop silent leads/tails. */
  scores?: Float64Array;
  framesCount?: number;
  /** True for each word that begins a new caption/lyric line (e.g. `word.cue`). */
  lineStarts?: boolean[];
}

/**
 * Group text tokens into words (a leading space starts a word) and time them
 * from tokenFrames(). Lone punctuation joins its neighbour. Words that DTW
 * stretched over a pause are tightened using the cross-attention profile and
 * sentence/line boundaries.
 */
export function alignWords(
  tok: WhisperTokenizer,
  tokens: number[],
  frames: Int32Array,
  offset: number,
  opts?: AlignWordsOptions,
): Word[] {
  const groups: { bytes: number[]; first: number; last: number }[] = [];
  tokens.forEach((id, i) => {
    const b = tok.tokenBytes(id);
    if (tok.startsWord(id) || !groups.length) groups.push({ bytes: [...b], first: i, last: i });
    else {
      const g = groups[groups.length - 1];
      g.bytes.push(...b);
      g.last = i;
    }
  });
  const utf8 = new TextDecoder();
  interface SpanWord extends Word {
    firstTok: number;
    lastTok: number;
  }
  let words: SpanWord[] = groups
    .map((g) => ({
      text: utf8.decode(Uint8Array.from(g.bytes)).trim(),
      start: offset + frames[g.first] * FRAME_SEC,
      end: offset + frames[g.last + 1] * FRAME_SEC,
      firstTok: g.first,
      lastTok: g.last,
    }))
    .filter((w) => w.text);

  // Punctuation on its own: opening marks go to the next word, others to the previous.
  const merged: SpanWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!/[\p{L}\p{N}]/u.test(w.text)) {
      const next = words[i + 1];
      if (OPENING.has(w.text[0]) && next) {
        words[i + 1] = {
          ...next,
          text: w.text + next.text,
          start: w.start,
          firstTok: Math.min(w.firstTok, next.firstTok),
        };
        continue;
      }
      const prev = merged[merged.length - 1];
      if (prev) {
        prev.text += w.text;
        prev.end = Math.max(prev.end, w.end);
        prev.lastTok = Math.max(prev.lastTok, w.lastTok);
        continue;
      }
    }
    merged.push({ ...w });
  }
  words = merged;

  const durations = words.map((w) => w.end - w.start).filter((d) => d > 0).sort((a, b) => a - b);
  // Floor the median so a cluster of collapsed 1-2 frame DTW tokens doesn't crush normal words.
  const median = Math.max(0.25, Math.min(0.7, durations.length ? durations[durations.length >> 1] : 0.7));
  const max = Math.max(0.5, median * 2);
  const scores = opts?.scores;
  const F = opts?.framesCount ?? 0;
  const lineStarts = opts?.lineStarts;
  const ATT_PAD_START = 3;
  const ATT_PAD_END = 5;
  const MAX_STRETCHED_MID = 10.0;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const origDur = w.end - w.start;
    if (origDur <= max) continue;
    let peakSec: number | null = null;
    if (scores && F > 0) {
      const f0 = Math.max(0, Math.round((w.start - offset) / FRAME_SEC));
      const f1 = Math.min(F, Math.round((w.end - offset) / FRAME_SEC));
      if (f1 - f0 > 4) {
        let peak = -Infinity;
        let peakF = f0;
        const vals = new Float64Array(f1 - f0);
        for (let f = f0; f < f1; f++) {
          let best = -Infinity;
          for (let r = w.firstTok; r <= w.lastTok; r++) {
            const v = scores[r * F + f];
            if (v > best) best = v;
          }
          vals[f - f0] = best;
          if (best > peak) {
            peak = best;
            peakF = f;
          }
        }
        if (peak > 0.2) {
          peakSec = offset + (peakF + 0.5) * FRAME_SEC;
          const thresh = Math.max(0.15, peak * 0.25);
          let first = -1;
          let last = -1;
          for (let k = 0; k < vals.length; k++) {
            if (vals[k] < thresh) continue;
            if (first < 0) first = f0 + k;
            last = f0 + k;
          }
          if (first >= 0 && last >= first) {
            const trimF0 = Math.max(f0, first - ATT_PAD_START);
            const trimF1 = Math.min(f1, last + 1 + ATT_PAD_END);
            if (trimF1 > trimF0) {
              w.start = Math.max(w.start, offset + trimF0 * FRAME_SEC);
              w.end = Math.min(w.end, offset + trimF1 * FRAME_SEC);
            }
          }
        }
      }
    }

    const dur = w.end - w.start;
    if (dur <= max) continue;
    const isEnd = SENTENCE_END.test(w.text) || Boolean(lineStarts?.[i + 1]) || i === words.length - 1;
    const isStart = i === 0 || SENTENCE_END.test(words[i - 1].text) || Boolean(lineStarts?.[i]);
    const tightened = dur < origDur * 0.85;
    // Line-end words can be legitimately held vocal notes; line-start stretches are pauses.
    const cap = tightened && isEnd && !isStart ? Math.max(max * 2.5, 2.5) : max;
    if (dur <= cap) continue;
    if (isEnd && !isStart) w.end = w.start + cap;
    else if (isStart && !isEnd) w.start = w.end - cap;
    else if (isStart && isEnd) {
      if (peakSec !== null) {
        let ns = Math.max(w.start, peakSec - cap / 2);
        const ne = Math.min(w.end, ns + cap);
        ns = Math.max(w.start, ne - cap);
        w.start = ns;
        w.end = ne;
      } else {
        w.start = w.end - cap;
      }
    } else if (dur > MAX_STRETCHED_MID) {
      // Middle words with no punctuation/lineStarts can still swallow a 15-20s silence.
      const midCap = Math.max(cap, 2.5);
      if (peakSec !== null) {
        let ns = Math.max(w.start, peakSec - midCap / 2);
        const ne = Math.min(w.end, ns + midCap);
        ns = Math.max(w.start, ne - midCap);
        w.start = ns;
        w.end = ne;
      } else {
        w.end = w.start + midCap;
      }
    }
  }

  // Prevent DTW vertical steps from emitting 0.00s / 0.02s collapsed words when room exists.
  const windowEnd = F > 0 ? offset + F * FRAME_SEC : Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const dur = w.end - w.start;
    const isEnd = SENTENCE_END.test(w.text) || Boolean(lineStarts?.[i + 1]) || i === words.length - 1;
    const prevEnd = i > 0 ? words[i - 1].end : offset;
    const nextStart = i + 1 < words.length ? words[i + 1].start : windowEnd;
    if (dur < 0.06 || (isEnd && dur < 0.35 && nextStart - w.end > 0.25)) {
      const target = isEnd ? 0.5 : 0.12;
      const need = Math.max(0, target - dur);
      const reserve = i + 1 < words.length ? 0.085 : 0;
      const rawAfter = Math.max(0, nextStart - w.end);
      const roomAfter = rawAfter > reserve ? rawAfter - reserve : dur < 0.04 ? rawAfter : 0;
      if (roomAfter > 0) {
        w.end += Math.min(need, roomAfter);
      }
      const remain = Math.max(0, target - (w.end - w.start));
      const roomBefore = Math.max(0, w.start - prevEnd);
      if (remain > 0 && roomBefore > 0) {
        w.start -= Math.min(remain, roomBefore);
      }
      // Last resort for completely zeroed words boxed in by long touching neighbours.
      if (w.end - w.start < 0.04) {
        if (i + 1 < words.length && words[i + 1].end - words[i + 1].start > 0.2) {
          const take = 0.06;
          w.end += take;
          words[i + 1].start = w.end;
        } else if (i > 0 && words[i - 1].end - words[i - 1].start > 0.2) {
          const take = 0.06;
          w.start -= take;
          words[i - 1].end = w.start;
        }
      }
    }
  }
  return words.map(({ text, start, end }) => ({ text, start, end }));
}

/**
 * Trims leading and trailing low-energy silence from each word using the 16 kHz
 * window audio (especially effective on separated vocals and clean pauses, while
 * leaving full-mix loud sections and held vocal notes intact). In place.
 */
export function trimSilence(words: Word[], pcm: Float32Array, offset: number, sampleRate = 16000): Word[] {
  const frameSamples = Math.round(sampleRate * FRAME_SEC);
  const F = Math.floor(pcm.length / frameSamples);
  if (F < 4 || !words.length) return words;
  const rms = new Float32Array(F);
  const nonZero: number[] = [];
  for (let f = 0; f < F; f++) {
    let e = 0;
    const base = f * frameSamples;
    for (let k = 0; k < frameSamples; k++) {
      const s = pcm[base + k];
      e += s * s;
    }
    const r = Math.sqrt(e / frameSamples);
    rms[f] = r;
    if (r > 1e-5) nonZero.push(r);
  }
  if (!nonZero.length) return words;
  nonZero.sort((a, b) => a - b);
  const peak = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.9))];
  if (peak < 1e-4) return words;
  const windowThresh = Math.max(peak * 0.1, 0.003);
  const padSec = 0.06;
  const minDur = 0.06;

  for (const w of words) {
    const a = Math.max(0, Math.floor((w.start - offset) / FRAME_SEC));
    const b = Math.min(F, Math.ceil((w.end - offset) / FRAME_SEC));
    if (b - a <= 4) continue;
    let wPeak = 0;
    for (let f = a; f < b; f++) if (rms[f] > wPeak) wPeak = rms[f];
    if (wPeak < 1e-4) continue;
    const thresh = Math.min(windowThresh, wPeak * 0.25);
    let first = -1;
    let last = -1;
    for (let f = a; f < b; f++) {
      if (rms[f] < thresh) continue;
      if (first < 0) first = f;
      last = f;
    }
    if (first < 0 || last < first) continue;
    const ns = Math.max(w.start, offset + first * FRAME_SEC - padSec);
    const ne = Math.min(w.end, offset + (last + 1) * FRAME_SEC + padSec);
    if (ne - ns >= minDur) {
      w.start = ns;
      w.end = ne;
    }
  }
  return words;
}
