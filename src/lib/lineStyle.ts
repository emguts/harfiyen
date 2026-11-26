import type { Word } from "../engine";

export type LinePos = NonNullable<Word["pos"]>;

export const LINE_POSITIONS: { value: LinePos; label: string }[] = [
  { value: "top", label: "Üstte" },
  { value: "middle", label: "Ortada" },
  { value: "bottom", label: "Altta" },
];

/** The given words with `key` set to `value`, or cleared when it is undefined. */
function setOn<K extends "pos" | "color">(words: Word[], indices: number[], key: K, value: Word[K] | undefined): Word[] {
  const pick = new Set(indices);
  let changed = false;
  const out = words.map((w, i) => {
    if (!pick.has(i) || w[key] === value) return w;
    changed = true;
    const next = { ...w };
    if (value === undefined) delete next[key];
    else next[key] = value;
    return next;
  });
  return changed ? out : words;
}

/** Place the words' subtitles at `pos` on screen, or back where the style puts them (undefined). */
export const setLinePos = (words: Word[], indices: number[], pos: LinePos | undefined) => setOn(words, indices, "pos", pos);

/** Colour the words, or give them the style's colour back (undefined). */
export const setWordColor = (words: Word[], indices: number[], color: string | undefined) =>
  setOn(words, indices, "color", color && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : undefined);

/** The place a group of words (a subtitle) asks for: the first word that has one. */
export const groupPos = (words: Word[]): LinePos | undefined => words.find((w) => w.pos)?.pos;
