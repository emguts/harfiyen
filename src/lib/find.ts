import type { Word } from "../engine";
import { replaceRange } from "./edit";

/** A hit in the transcript read as one text (words joined by single spaces). */
export interface Match {
  /** First and last word the hit touches. */
  first: number;
  last: number;
  /** Character range in the joined text. */
  from: number;
  to: number;
}

// Lower case in the text's language (Turkish: I -> ı) that never changes the
// length, so offsets in the folded text are offsets in the original.
const fold = (s: string, lang: string) =>
  Array.from(s, (c) => {
    const l = c.toLocaleLowerCase(lang);
    return l.length === c.length ? l : c;
  }).join("");

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

/** Collapse runs of spaces the way the joined transcript does. */
export const squash = (s: string) => s.trim().split(/\s+/).filter(Boolean).join(" ");

/** Start offset of every word in the joined text. */
function offsets(words: Word[]): number[] {
  const out = new Array<number>(words.length);
  let at = 0;
  words.forEach((w, i) => {
    out[i] = at;
    at += w.text.length + 1;
  });
  return out;
}

/** How a query is read. */
export interface FindOptions {
  /** Hits must not touch a letter or digit on either side. */
  wholeWord?: boolean;
  /** The query is a regular expression (JavaScript syntax, case-insensitive). */
  regex?: boolean;
}

/** The query as a regular expression, or the reason it is not one. */
export function compileQuery(query: string, regex: boolean): RegExp | string | null {
  if (!regex) return null;
  if (!query.trim()) return null;
  try {
    return new RegExp(query, "giu");
  } catch (e) {
    return (e as Error).message.replace(/^Invalid regular expression: /, "");
  }
}

/** Character ranges of the hits in `text` (the joined transcript). */
function ranges(text: string, query: string, opts: FindOptions, lang: string): [number, number][] {
  const out: [number, number][] = [];
  const keep = (from: number, to: number) => !opts.wholeWord || (!isWordChar(text[from - 1]) && !isWordChar(text[to]));
  if (opts.regex) {
    const re = compileQuery(dotted(query, lang), true);
    if (!(re instanceof RegExp)) return out;
    for (const m of dotted(text, lang).matchAll(re)) {
      const from = m.index ?? 0;
      const to = from + m[0].length;
      if (to > from && keep(from, to)) out.push([from, to]);
    }
    return out;
  }
  const q = fold(squash(query), lang);
  if (!q) return out;
  const folded = fold(text, lang);
  for (let from = folded.indexOf(q); from >= 0; ) {
    const to = from + q.length;
    if (!keep(from, to)) {
      from = folded.indexOf(q, from + 1);
      continue;
    }
    out.push([from, to]);
    from = folded.indexOf(q, to);
  }
  return out;
}

/**
 * Every non-overlapping occurrence of `query`, ignoring case. A query may
 * span several words. With `wholeWord`, hits must not touch a letter or
 * digit on either side (so "Ali" finds "Ali'nin" but not "Alim"). With
 * `regex`, the query is a regular expression; an invalid one finds nothing.
 */
export function findMatches(words: Word[], query: string, opts: FindOptions | boolean = {}, lang = "tr"): Match[] {
  const o = typeof opts === "boolean" ? { wholeWord: opts } : opts;
  if (!words.length) return [];
  const text = words.map((w) => w.text).join(" ");
  const starts = offsets(words);
  const out: Match[] = [];
  let w = 0;
  for (const [from, to] of ranges(text, query, o, lang)) {
    while (w + 1 < words.length && starts[w + 1] <= from) w++;
    let last = w;
    while (last + 1 < words.length && starts[last + 1] < to) last++;
    out.push({ first: w, last, from, to });
  }
  return out;
}

/**
 * Turkish and Azerbaijani I's, in a form a case-insensitive RegExp folds as these languages do: İ is
 * the capital of i and I that of ı, where JavaScript pairs I with i. One letter for one, so offsets
 * stay those of the original text.
 */
const dotted = (s: string, lang: string) => (/^(tr|az)/i.test(lang) ? s.replace(/İ/g, "i").replace(/I/g, "ı") : s);

/** `$1`, `$&` and `$$` in a regex replacement, filled from the hit at `from` (with the text as written). */
function expand(text: string, from: number, query: string, replacement: string, lang: string): string {
  let re: RegExp;
  try {
    re = new RegExp(dotted(query, lang), "iuyd");
  } catch {
    return replacement;
  }
  re.lastIndex = from;
  const m = re.exec(dotted(text, lang));
  if (!m?.indices) return replacement;
  const at = m.indices;
  const group = (k: number) => (at[k] ? text.slice(at[k][0], at[k][1]) : "");
  return replacement.replace(/\$(\$|&|\d{1,2})/g, (all, g: string) =>
    g === "$" ? "$" : g === "&" ? group(0) : +g < m.length ? group(+g) : all,
  );
}

/** Capitalise the replacement when the text it replaces started with a capital. */
function keepCapital(found: string, replacement: string, lang: string): string {
  const a = found[0];
  const b = replacement[0];
  if (!a || !b || fold(a, lang) === a || fold(b, lang) !== b) return replacement;
  return b.toLocaleUpperCase(lang) + replacement.slice(1);
}

/**
 * Replace the given hits (from findMatches on the same words) with
 * `replacement`. Words left untouched keep their timing; see replaceRange.
 * `asWritten`: the replacement keeps its own capitals, even at a sentence's start.
 */
export function replaceMatches(
  words: Word[],
  matches: Match[],
  replacement: string,
  lang = "tr",
  /** The regex query the hits came from, for `$1`-style groups in the replacement. */
  regex?: string,
  /** The replacement keeps its own capitals, even at a sentence's start. */
  asWritten = false,
): Word[] {
  if (!matches.length) return words;
  const text = words.map((w) => w.text).join(" ");
  const starts = offsets(words);
  const rep = squash(replacement);

  // Hits that share a word are rewritten together.
  const groups: Match[][] = [];
  for (const m of matches) {
    const g = groups[groups.length - 1];
    if (g && m.first <= g[g.length - 1].last) g.push(m);
    else groups.push([m]);
  }

  // Back to front, so earlier word indices stay valid.
  let out = words;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const first = g[0].first;
    const last = g[g.length - 1].last;
    let at = starts[first];
    let next = "";
    for (const m of g) {
      const r = regex === undefined ? rep : squash(expand(text, m.from, regex, replacement, lang));
      next += text.slice(at, m.from) + (asWritten ? r : keepCapital(text.slice(m.from, m.to), r, lang));
      at = m.to;
    }
    next += text.slice(at, starts[last] + words[last].text.length);
    out = replaceRange(out, first, last - first + 1, next);
  }
  return out;
}
