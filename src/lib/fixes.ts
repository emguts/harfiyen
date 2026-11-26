import type { Word } from "../engine";
import { buildCues, cueText, importedCues } from "./cues";
import type { CheckProfile } from "./subtitleCheck";

export type FixId = "spaces" | "punct" | "capital" | "overlap" | "short" | "gap" | "fast";

export const FIXES: { id: FixId; name: string }[] = [
  { id: "spaces", name: "Fazla boşlukları sil" },
  { id: "punct", name: "Noktalamadan önceki boşluğu sil" },
  { id: "capital", name: "Cümle başını büyük harf yap" },
  { id: "overlap", name: "Çakışan zamanları düzelt" },
  { id: "short", name: "Kısa altyazıları uzat" },
  { id: "gap", name: "Çok kısa boşlukları kapat" },
  { id: "fast", name: "Hızlı altyazıları uzat" },
];

const PUNCT_ONLY = /^[.,;:!?…)\]»”]+$/;
const OPENER_END = /[(\[«“]$/;
const SENTENCE_END = /[.?!…]$/;
/** Least length a line keeps when its end is pulled back. */
const MIN_LEN = 0.05;
const EPS = 1e-6;

type Step = { words: Word[]; n: number };

/** Drops or merges words; a removed line start passes its `cue` on to the next kept word. */
function rebuild(words: Word[], visit: (w: Word, out: Word[]) => Word | null | "merged"): Step {
  const out: Word[] = [];
  let carry = false;
  let n = 0;
  for (const w of words) {
    const r = visit(w, out);
    if (r === "merged" || r === null) {
      n++;
      if (w.cue) carry = true;
      continue;
    }
    if (r !== w) n++;
    if (carry && !r.cue) {
      out.push({ ...r, cue: true });
      if (r === w) n++;
    } else out.push(r);
    carry = false;
  }
  return n ? { words: out, n } : { words, n: 0 };
}

function fixSpaces(words: Word[]): Step {
  return rebuild(words, (w) => {
    const text = w.text.replace(/\s+/g, " ").trim();
    if (!text) return null;
    return text === w.text ? w : { ...w, text };
  });
}

function fixPunct(words: Word[]): Step {
  return rebuild(words, (w, out) => {
    const prev = out[out.length - 1];
    if (prev && (PUNCT_ONLY.test(w.text) || OPENER_END.test(prev.text))) {
      out[out.length - 1] = { ...prev, text: prev.text + w.text, end: Math.max(prev.end, w.end) };
      return "merged";
    }
    return w;
  });
}

function capitalize(words: Word[], lang: string): Step {
  let n = 0;
  const out = words.map((w, i) => {
    if (i > 0 && !SENTENCE_END.test(words[i - 1].text)) return w;
    const first = w.text.charAt(0);
    if (!/\p{L}/u.test(first)) return w;
    const up = first.toLocaleUpperCase(lang);
    if (up === first) return w;
    n++;
    return { ...w, text: up + w.text.slice(1) };
  });
  return n ? { words: out, n } : { words, n: 0 };
}

const linesOf = (words: Word[]) => importedCues(words) ?? buildCues(words);

/** Moves the end of some lines' last word; `target` returns the new end or null to leave it. */
function retimeEnds(
  words: Word[],
  target: (end: number, start: number, next: { start: number } | undefined, lastStart: number, text: string) => number | null,
): Step {
  const lines = linesOf(words);
  let out: Word[] | null = null;
  let n = 0;
  lines.forEach((line, i) => {
    const li = line.first + line.words.length - 1;
    const last = words[li];
    const end = target(line.end, line.start, lines[i + 1], last.start, cueText(line));
    if (end === null || Math.abs(end - last.end) < EPS) return;
    out ??= words.slice();
    out[li] = { ...last, end };
    n++;
  });
  return out ? { words: out, n } : { words, n: 0 };
}

const fixOverlap = (words: Word[]): Step =>
  retimeEnds(words, (end, _s, next, lastStart) => {
    if (!next || end <= next.start + EPS) return null;
    return next.start - lastStart >= MIN_LEN ? next.start : null;
  });

const fixGap = (words: Word[], p: CheckProfile): Step =>
  retimeEnds(words, (end, _s, next) => {
    if (!next) return null;
    const gap = next.start - end;
    return gap > 0.001 && gap < p.minGap ? next.start : null;
  });

const fixShort = (words: Word[], p: CheckProfile): Step =>
  retimeEnds(words, (end, start, next) => {
    if (end - start >= p.minDuration - EPS) return null;
    const goal = start + p.minDuration;
    const t = next ? Math.min(goal, next.start - p.minGap) : goal;
    return t > end + EPS ? t : null;
  });

/**
 * A line read faster than the profile allows stays on longer: its end moves on until the reading speed
 * fits, as far as the next line (less the least gap) and the longest a line may stay.
 */
const fixFast = (words: Word[], p: CheckProfile): Step =>
  retimeEnds(words, (end, start, next, _lastStart, text) => {
    const chars = text.length;
    if (!chars || chars / Math.max(end - start, 0.001) <= p.maxCps) return null;
    const goal = Math.min(start + chars / p.maxCps, start + p.maxDuration);
    const t = next ? Math.min(goal, next.start - p.minGap) : goal;
    return t > end + EPS ? t : null;
  });

/** Applies the chosen fixes in a fixed order; the same array comes back when nothing changed. */
export function applyFixes(
  words: Word[],
  ids: FixId[],
  profile: CheckProfile,
  lang = "tr",
): { words: Word[]; counts: Record<FixId, number> } {
  const counts: Record<FixId, number> = { spaces: 0, punct: 0, capital: 0, overlap: 0, short: 0, gap: 0, fast: 0 };
  let cur = words;
  const run = (id: FixId, f: () => Step) => {
    if (!ids.includes(id)) return;
    const r = f();
    counts[id] = r.n;
    cur = r.words;
  };
  run("spaces", () => fixSpaces(cur));
  run("punct", () => fixPunct(cur));
  run("capital", () => capitalize(cur, lang));
  run("overlap", () => fixOverlap(cur));
  run("gap", () => fixGap(cur, profile));
  run("short", () => fixShort(cur, profile));
  run("fast", () => fixFast(cur, profile));
  return { words: cur, counts };
}
