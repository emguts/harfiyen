// The languages by code, for what is said to the user and for checking what they ask for.

import type { LangChoice } from "../../src/engine/config";
import { isMtLang, MT_LANGS, SPEECH_LANGS, type SpeechLang } from "../../src/engine/languages";
import { hasDottedI, isSpeechLang, langName, transcriptLang } from "../../src/lib/lang";

export { hasDottedI, isMtLang, isSpeechLang, langName, MT_LANGS, SPEECH_LANGS, transcriptLang };
export type { LangChoice };

/** Language names as the app writes them, by code. */
export const LANG_NAMES: Record<string, string> = Object.fromEntries(SPEECH_LANGS.map((l) => [l.code, l.name]));

const [first, ...rest] = SPEECH_LANGS.map((l) => l.code) as SpeechLang[];
/** The codes for a zod enum: Whisper's languages. */
export const SPEECH_CODES = [first, ...rest] as [SpeechLang, ...SpeechLang[]];
/** The codes for a zod enum: auto-detect plus Whisper's languages. */
export const LANG_CHOICES = ["auto", ...SPEECH_CODES] as [LangChoice, ...LangChoice[]];
