import type { Word } from "../engine";

export interface Cue {
  start: number;
  end: number;
  /** Index of the first word in the flat word list. */
  first: number;
  words: Word[];
}

export interface CueRules {
  /** A pause this long starts a new cue. */
  gap: number;
  maxDuration: number;
  maxChars: number;
  maxWords?: number;
  /**
   * A cue shown shorter than this (until the next word starts) takes the
   * next word too, even past maxWords, so short words do not flash by.
   */
  minDuration?: number;
}

/** Subtitle-friendly defaults: two lines of ~42 characters. */
export const SUBTITLE_RULES: CueRules = { gap: 0.8, maxDuration: 6.5, maxChars: 84 };

/** On-screen reading: longer lines, broken at pauses. */
export const READING_RULES: CueRules = { gap: 0.8, maxDuration: 14, maxChars: 220 };

export function buildCues(words: Word[], rules: CueRules = SUBTITLE_RULES): Cue[] {
  const cues: Cue[] = [];
  let cur: Cue | null = null;
  let chars = 0;
  words.forEach((w, i) => {
    const prev = i > 0 ? words[i - 1].text : "";
    // A sentence end starts a new cue, unless the cue would be a lone word.
    const sentenceEnd = /[.?!…]$/.test(prev) && !!cur && (chars >= 12 || cur.end - cur.start >= 0.8);
    // A cue of maxWords takes one more word only while it would flash by,
    // and never past a sentence end.
    const brief = !!cur && w.start - cur.start < (rules.minDuration ?? 0) && !/[.?!…]$/.test(prev);
    const full = !!cur && cur.words.length >= (rules.maxWords ?? Infinity) && !brief;
    // A line of an imported subtitle file or of an aligned text always starts anew, and so does another
    // speaker or a line placed elsewhere on screen by hand.
    const brk =
      !cur ||
      !!w.cue ||
      w.speaker !== cur.words[cur.words.length - 1].speaker ||
      w.pos !== cur.words[cur.words.length - 1].pos ||
      sentenceEnd ||
      full ||
      w.start - cur.end >= rules.gap ||
      w.end - cur.start > rules.maxDuration ||
      chars + 1 + w.text.length > rules.maxChars;
    if (brk) {
      cur = { start: w.start, end: w.end, first: i, words: [w] };
      cues.push(cur);
      chars = w.text.length;
    } else {
      cur!.words.push(w);
      cur!.end = w.end;
      chars += 1 + w.text.length;
    }
  });
  return rebalanceOrphanCues(cues, rules);
}

const SENTENCE_END_PUNCT = /[.?!…]["'”’»)\]]*$/;
const CLAUSE_END_PUNCT = /[,;:]["'”’»)\]]*$/;
const ORPHAN_MAX_WORDS = 2;
const ORPHAN_MIN_DUR = 0.8;

const textChars = (ws: Word[]) => ws.reduce((sum, w, idx) => sum + (idx > 0 ? 1 : 0) + w.text.length, 0);
const spanDur = (ws: Word[]) => ws[ws.length - 1].end - ws[0].start;

/**
 * Prevents 1-2 word trailing cues (<0.8s) from splitting off mid-sentence due to
 * greedy maxChars/maxDuration cuts by merging or rebalancing words with the preceding cue.
 * Never crosses explicit `cue` marks, speaker/position changes, sentence ends, or `rules.gap`,
 * and never alters any word timestamp.
 */
function rebalanceOrphanCues(cues: Cue[], rules: CueRules): Cue[] {
  if (cues.length < 2 || rules.maxWords !== undefined || !Number.isFinite(rules.maxChars)) return cues;
  for (let i = 1; i < cues.length; i++) {
    const prev = cues[i - 1];
    const cur = cues[i];
    if (cur.words.length > ORPHAN_MAX_WORDS) continue;
    const curDur = cur.end - cur.start;
    if (curDur >= ORPHAN_MIN_DUR) continue;
    const prevLast = prev.words[prev.words.length - 1];
    const curFirst = cur.words[0];
    if (curFirst.cue) continue;
    if (curFirst.speaker !== prevLast.speaker || curFirst.pos !== prevLast.pos) continue;
    if (SENTENCE_END_PUNCT.test(prevLast.text)) continue;
    if (cur.start - prev.end >= rules.gap) continue;

    const combined = [...prev.words, ...cur.words];
    const combinedChars = textChars(combined);
    const combinedDur = spanDur(combined);
    if (combinedChars <= rules.maxChars && combinedDur <= rules.maxDuration) {
      prev.words = combined;
      prev.end = cur.end;
      cues.splice(i, 1);
      i--;
      continue;
    }

    if (combined.length < 4) continue;
    let bestSplit = -1;
    let bestScore = Infinity;
    for (let split = 2; split <= combined.length - 2; split++) {
      const a = combined.slice(0, split);
      const b = combined.slice(split);
      if (b[0].cue) continue;
      const charsA = textChars(a);
      const charsB = textChars(b);
      const durA = spanDur(a);
      const durB = spanDur(b);
      if (charsA > rules.maxChars || charsB > rules.maxChars) continue;
      if (durA > rules.maxDuration || durB > rules.maxDuration) continue;
      const bothReadable = durA >= ORPHAN_MIN_DUR && durB >= ORPHAN_MIN_DUR;
      const minDur = Math.min(durA, durB);
      if (!bothReadable && minDur <= curDur + 0.05) continue;
      // Prefer splits that keep both cues >= 0.8s, break at commas/clauses, and balance lengths.
      const clauseBonus = CLAUSE_END_PUNCT.test(a[a.length - 1].text) && Math.min(charsA, charsB) >= combinedChars * 0.25 ? -20 : 0;
      const score = (bothReadable ? 0 : 1000) + Math.abs(charsA - charsB) + clauseBonus;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = split;
      }
    }
    if (bestSplit > 0) {
      const a = combined.slice(0, bestSplit);
      const b = combined.slice(bestSplit);
      prev.words = a;
      prev.end = a[a.length - 1].end;
      cues[i] = { start: b[0].start, end: b[b.length - 1].end, first: prev.first + bestSplit, words: b };
    }
  }
  return cues;
}

/**
 * The lines of an imported subtitle file or an aligned text (words marked
 * `cue`), or null when the words were transcribed. Subtitle exports and the
 * transcript keep them; caption styles break there too, and within a line
 * group words their own way.
 */
export function importedCues(words: Word[]): Cue[] | null {
  if (!words.some((w) => w.cue)) return null;
  const cues: Cue[] = [];
  words.forEach((w, i) => {
    const cur = cues[cues.length - 1];
    if (w.cue || !cur) cues.push({ start: w.start, end: w.end, first: i, words: [w] });
    else {
      cur.words.push(w);
      cur.end = w.end;
    }
  });
  return cues;
}

export const cueText = (c: Cue) => c.words.map((w) => w.text).join(" ");
