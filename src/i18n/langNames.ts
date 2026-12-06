// Names of the languages the app speaks, as the interface writes them: the Turkish ones are our own, the rest
// come from the browser (Intl.DisplayNames). Apart from lib/lang, which the video worker loads.

import type { LangChoice } from "../engine/config";
import { SPEECH_LANGS } from "../engine/languages";
import { languageName, locale, T } from ".";

export const LANG_NAMES: Record<string, string> = Object.fromEntries(
  SPEECH_LANGS.map((l) => [l.code, locale === "tr" ? l.name : languageName(l.code)]),
);

/** Any language's name in the interface's language ("fr" → "Fransızca"); the code itself when the browser does not know it. */
export function langName(code: string): string {
  if (LANG_NAMES[code]) return LANG_NAMES[code];
  let name: string | undefined;
  try {
    name = languageName(code);
  } catch {
    name = undefined;
  }
  return name && name !== code ? name.charAt(0).toLocaleUpperCase(locale) + name.slice(1) : code.toUpperCase();
}

/** The name of a language choice, "Otomatik" for Whisper's own. */
export const choiceName = (l: LangChoice) => (l === "auto" ? T.videoLang.automatic : langName(l));
