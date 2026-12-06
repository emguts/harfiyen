// Languages. The transcript's is the project's (DecodeOptions.lang, or with
// "auto" the one Whisper heard most); this is the one when nothing says otherwise.
// Names of languages live in i18n/langNames (they follow the interface's language); this file stays free of
// the interface's strings, since the video worker loads it.

import type { LangChoice, SpeechLang } from "../engine/config";
import { isMtLang, SPEECH_LANGS } from "../engine/languages";

export const TRANSCRIPT_LANG = "tr";

/** Whether a transcript in `lang` can be translated (and into it). */
export const hasTranslation = (lang: string) => isMtLang(lang);

export const isSpeechLang = (code: string): code is SpeechLang => SPEECH_LANGS.some((l) => l.code === code);

/**
 * The language a transcript is in: the one chosen, or with "auto" the one
 * Whisper heard most (`detected`); Turkish until it has heard anything.
 */
export const transcriptLang = (chosen: LangChoice | undefined, detected?: string): string =>
  chosen === "auto" ? (detected ?? TRANSCRIPT_LANG) : (chosen ?? TRANSCRIPT_LANG);

/** Languages with a dotted and a dotless i (i ↔ İ, ı ↔ I). */
export const hasDottedI = (lang: string) => lang === "tr" || lang === "az";
