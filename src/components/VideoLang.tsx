import type { LangChoice } from "../engine";
import { MAIN_LANGS, SPEECH_LANGS } from "../engine/languages";
import { LANG_NAMES, langName } from "../i18n/langNames";
import { modelKnows, type ModelInfo } from "../models";
import { OPT_NOTE, OPT_TITLE, Select, type Option } from "./Select";
import { T } from "../i18n";

const OPTIONS: Option<LangChoice>[] = [
  { value: "auto", label: T.videoLang.automatic },
  ...SPEECH_LANGS.filter((l) => MAIN_LANGS.includes(l.code)).map((l) => ({
    value: l.code,
    label: LANG_NAMES[l.code],
    group: T.videoLang.main,
  })),
  ...SPEECH_LANGS.filter((l) => !MAIN_LANGS.includes(l.code)).map((l) => ({
    value: l.code,
    label: LANG_NAMES[l.code],
    group: T.videoLang.other,
  })),
];

/** The language spoken in the media, chosen before transcribing. */
export function VideoLang({
  value,
  onChange,
  music,
  onMusic,
  vocals,
  onVocals,
  disabled,
}: {
  value: LangChoice;
  onChange: (l: LangChoice) => void;
  /** Songs: Whisper keeps sung words the speech VAD would drop. */
  music?: boolean;
  onMusic?: (on: boolean) => void;
  /** Music mode: separate the vocals from the band before Whisper hears them. */
  vocals?: boolean;
  onVocals?: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-[12px] text-fg-2">
      <span className="flex min-w-[230px] flex-1 items-center gap-2.5">
        <span className="flex-none">{T.videoLang.label}</span>
        <Select<LangChoice>
          label={T.videoLang.label}
          value={value}
          options={OPTIONS}
          onChange={onChange}
          disabled={disabled}
          render={(o, inList) => (
            <span className="flex min-w-0 items-baseline justify-between gap-3">
              <span className={OPT_TITLE}>{o.label}</span>
              {inList && o.value === "auto" && <span className={`${OPT_NOTE} flex-none`}>{T.videoLang.detects}</span>}
              {inList && o.value !== "auto" && !MAIN_LANGS.includes(o.value) && (
                <span className={`${OPT_NOTE} flex-none`}>{T.videoLang.experimental}</span>
              )}
            </span>
          )}
        />
      </span>
      {onMusic && (
        <label className="flex items-center gap-1.5" title={T.videoLang.musicTip}>
          <input type="checkbox" checked={!!music} disabled={disabled} onChange={(e) => onMusic(e.target.checked)} />
          {T.videoLang.music}
        </label>
      )}
      {music && onVocals && (
        <label className="flex items-center gap-1.5" title={T.videoLang.vocalsTip}>
          <input type="checkbox" checked={!!vocals} disabled={disabled} onChange={(e) => onVocals(e.target.checked)} />
          {T.videoLang.vocals}
        </label>
      )}
    </div>
  );
}

/** Why the chosen model cannot transcribe `lang`, if it cannot; `gpuReason`: why Whisper cannot run here. */
export function langProblem(lang: LangChoice, model: ModelInfo, gpuReason: string | null) {
  if (modelKnows(model, lang)) return null;
  if (lang === "auto") return gpuReason ? T.videoLang.autoWhisperOnly(gpuReason) : T.videoLang.autoTurkishOnly(model.name);
  if (gpuReason) return T.videoLang.whisperOnly(langName(lang), gpuReason);
  return T.videoLang.turkishOnly(model.name, langName(lang));
}
