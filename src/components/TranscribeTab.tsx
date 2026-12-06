import { useMemo, type ComponentProps } from "react";
import type { DecodingMethod, LangChoice } from "../engine";
import { isMtLang, MT_LANGS } from "../engine/languages";
import type { Cue } from "../lib/cues";
import type { JumpCut } from "../lib/cuts";
import type { FixId } from "../lib/fixes";
import { hasTranslation } from "../lib/lang";
import { choiceName, LANG_NAMES, langName } from "../i18n/langNames";
import { T } from "../i18n";
import { writeNumbers, type NumberMode } from "../lib/numbers";
import type { CheckProfileId } from "../lib/subtitleCheck";
import type { TranslationLang } from "../lib/translation";
import type { EngineState, Job } from "../lib/useTranscriber";
import { translateProgress, type TranslateState } from "../lib/useTranslator";
import { modelInfo, MT_PACKS, mtRoute, type ModelId } from "../models";
import { CheckSection } from "./CheckSection";
import { Progress } from "./Indicators";
import { JumpCutSection, type JumpCutSummary } from "./JumpCutSection";
import { MethodPicker, methodTitle } from "./MethodPicker";
import { OPT, OPT_NOTE, OPT_TEXT, OPT_TITLE, Select, type Option } from "./Select";
import { SpeakersSection } from "./SpeakersSection";
import { TimingSection } from "./TimingSection";
import { Button, Hint, Row, RowGroup, RowLabel, Section, SectionActions, STUDIO, Switch } from "./ui";
import { VideoLang } from "./VideoLang";
import { WordsSection } from "./Vocabulary";

// Each option shows its result rather than its rule.
const NUMBER_MODES: { value: NumberMode; label: string; sample: string }[] = [
  {
    value: "rule",
    label: T.inspector.numbersRule,
    sample: T.inspector.numbersRuleSample,
  },
  {
    value: "all",
    label: T.inspector.numbersAll,
    sample: T.inspector.numbersAllSample,
  },
  {
    value: "keep",
    label: T.inspector.numbersKeep,
    sample: T.inspector.numbersKeepSample,
  },
];

export type TimingShotsProps = Pick<
  ComponentProps<typeof TimingSection>,
  "shots" | "onFindShots" | "onCancelShots" | "shotMoves" | "onSnapShots" | "autoShots" | "onAutoShots"
>;

export interface TranscribeTabProps {
  model: ModelId;
  method: DecodingMethod;
  onMethod: (m: DecodingMethod) => void;
  job: Job | null;
  engine: EngineState;
  onRestart: () => void;
  onResume?: () => void;
  onCancel: () => void;
  autoPunct: boolean;
  onAutoPunct: (on: boolean) => void;
  onPunctuate: () => void;
  punctBusy: boolean;
  numberMode: NumberMode;
  onNumberMode: (m: NumberMode) => void;
  onNumbers: () => void;
  translate: TranslateState;
  translation: boolean;
  translationLang: string | null;
  translationStale: boolean;
  targetLang: TranslationLang;
  onTargetLang: (l: TranslationLang) => void;
  canTranslate: boolean;
  onTranslate: () => void;
  onCancelTranslate: () => void;
  sourceLang: string;
  videoLang: LangChoice;
  onVideoLang: (l: LangChoice) => void;
  music: boolean;
  onMusic: (on: boolean) => void;
  vocals: boolean;
  onVocals: (on: boolean) => void;
  langIssue: string | null;
  onShiftAll: ((seconds: number) => void) | null;
  frameRate?: number | null;
  offFrame?: number;
  onSnapFrames?: () => void;
  shots?: TimingShotsProps;
  checkCues: Cue[] | null;
  onFix?: (ids: FixId[], profileId: CheckProfileId) => void;
  previewFix?: (ids: FixId[], profileId: CheckProfileId) => number;
  onSeek: (t: number) => void;
  jumpCut: JumpCut;
  onJumpCut: (j: JumpCut) => void;
  jumpCutUnavailable: string | null;
  jumpCutSummary: JumpCutSummary | null;
  hasManualCuts?: boolean;
  onRestoreManualCuts?: () => void;
  speakers: ComponentProps<typeof SpeakersSection>;
  /** The project's words the models do not know. */
  words: ComponentProps<typeof WordsSection>;
}

/**
 * The "Metin" tab of the Inspector. Mounted only while active so expensive
 * dry-runs (such as Turkish number formatting counts) never run on other tabs.
 */
export function TranscribeTab({
  model,
  method,
  onMethod,
  job,
  engine,
  onRestart,
  onResume,
  onCancel,
  autoPunct,
  onAutoPunct,
  onPunctuate,
  punctBusy,
  numberMode,
  onNumberMode,
  onNumbers,
  translate,
  translation,
  translationLang,
  translationStale,
  targetLang,
  onTargetLang,
  canTranslate,
  onTranslate,
  onCancelTranslate,
  sourceLang,
  videoLang,
  onVideoLang,
  music,
  onMusic,
  vocals,
  onVocals,
  langIssue,
  onShiftAll,
  frameRate,
  offFrame,
  onSnapFrames,
  shots,
  checkCues,
  onFix,
  previewFix,
  onSeek,
  jumpCut,
  onJumpCut,
  jumpCutUnavailable,
  jumpCutSummary,
  hasManualCuts,
  onRestoreManualCuts,
  speakers,
  words,
}: TranscribeTabProps) {
  const running = job?.status === "running";
  const translating = translateProgress(translate);
  const info = modelInfo(model);
  // Whisper punctuates by itself: the section is for Seda, or for a Seda transcript that is open.
  const sedaJob = !!job && !modelInfo(job.model).punctuates;
  const showPunct = !info.punctuates || sedaJob;
  const numbersApply = sourceLang === "tr";

  // Lazy dry run: only runs while TranscribeTab is mounted and sourceLang is Turkish.
  const numberChanges = useMemo(() => {
    if (!numbersApply || !job || job.status !== "done" || numberMode === "keep") return 0;
    const before = new Set(job.words);
    return writeNumbers(job.words, numberMode).filter((w) => !before.has(w)).length;
  }, [numbersApply, job, numberMode]);

  const otherLang = !!job && (job.options.lang ?? "tr") !== videoLang;
  const differs =
    job &&
    (otherLang ||
      model !== job.model ||
      (model === "seda" && method !== job.options.method));
  const restartLabel =
    job?.status === "idle"
      ? T.inspector.transcribe
      : !differs
        ? T.inspector.retranscribe
        : otherLang
          ? videoLang === "auto"
            ? T.inspector.retranscribeAuto
            : T.inspector.retranscribeAs(choiceName(videoLang))
          : model !== job.model
            ? T.inspector.retranscribeWith(info.name)
            : T.inspector.retranscribeWith(methodTitle(method));

  const route = isMtLang(sourceLang) ? mtRoute(sourceLang, targetLang) : [];
  const targetOptions = useMemo<Option<TranslationLang>[]>(
    () =>
      MT_LANGS.filter((l) => l !== sourceLang).map((l) => ({
        value: l,
        label: LANG_NAMES[l],
      })),
    [sourceLang],
  );

  return (
    <div className={STUDIO}>
      <Section title={T.inspector.language}>
        <VideoLang
          value={videoLang}
          onChange={onVideoLang}
          music={music}
          onMusic={onMusic}
          vocals={vocals}
          onVocals={onVocals}
          disabled={running}
        />
        {langIssue ? (
          <Hint>{langIssue}</Hint>
        ) : (
          <Hint>{T.inspector.languageHint}</Hint>
        )}
      </Section>
      <WordsSection {...words} />
      <TimingSection onShiftAll={onShiftAll} fps={frameRate} offFrame={offFrame} onSnapFrames={onSnapFrames} {...shots} />
      <CheckSection
        cues={checkCues}
        speakers={speakers.speakers?.names}
        onSeek={onSeek}
        onFix={onFix}
        previewFix={previewFix}
      />
      <JumpCutSection
        value={jumpCut}
        onChange={onJumpCut}
        unavailable={jumpCutUnavailable}
        summary={jumpCutSummary}
        hasManualCuts={hasManualCuts}
        onRestoreManual={onRestoreManualCuts}
      />
      <SpeakersSection {...speakers} />
      <Section title={T.inspector.accuracy}>
        {info.id === "seda" ? (
          <MethodPicker value={method} onChange={onMethod} disabled={running} />
        ) : info.id === "mihu" ? (
          <Hint>{T.inspector.mihuHint(info.name)}</Hint>
        ) : (
          <Hint>{T.inspector.chunkHint(info.name, info.engine === "duyu" ? "12–15" : "30")}</Hint>
        )}
        {job && (
          <SectionActions>
            {running ? (
              <Button onClick={onCancel}>{T.inspector.stop}</Button>
            ) : onResume ? (
              <>
                <Button variant="primary" onClick={onResume}>
                  {T.inspector.resume}
                </Button>
                <Button disabled={!!langIssue} onClick={onRestart}>
                  {restartLabel}
                </Button>
              </>
            ) : (
              <Button variant="primary" disabled={!!langIssue} onClick={onRestart}>
                {restartLabel}
              </Button>
            )}
          </SectionActions>
        )}
      </Section>
      {showPunct && (
        <Section title={T.inspector.punct}>
          <Row>
            <RowLabel wide>{T.inspector.autoPunct}</RowLabel>
            <Switch checked={autoPunct} onChange={(e) => onAutoPunct(e.target.checked)} />
          </Row>
          <Hint>{T.inspector.punctHint}</Hint>
          {/* Not on a Whisper transcript: it would replace Whisper's own punctuation with a weaker one. */}
          {sedaJob && (
            <SectionActions>
              <Button disabled={running || punctBusy || !job.words.length} onClick={onPunctuate}>
                {punctBusy ? T.inspector.adding : T.inspector.applyNow}
              </Button>
            </SectionActions>
          )}
        </Section>
      )}
      {/* The number rules are Turkish. */}
      {numbersApply && (
        <Section title={T.inspector.numbers}>
          <Select<NumberMode>
            label={T.inspector.numbers}
            value={numberMode}
            options={NUMBER_MODES}
            onChange={onNumberMode}
            render={(o, inList) => (
              <span className={OPT}>
                <span className={OPT_TEXT}>
                  <span className={OPT_TITLE}>{o.label}</span>
                  {inList && (
                    <span className={OPT_NOTE}>{NUMBER_MODES.find((m) => m.value === o.value)!.sample}</span>
                  )}
                </span>
              </span>
            )}
          />
          <Hint>
            {NUMBER_MODES.find((m) => m.value === numberMode)!.sample}
            {numberMode !== "keep" &&
              T.inspector.numbersHint}
          </Hint>
          {job && numberMode !== "keep" && (
            <SectionActions>
              <Button disabled={running || !numberChanges} onClick={onNumbers}>
                {running
                  ? T.inspector.applyNow
                  : numberChanges
                    ? T.inspector.fixNumbers(numberChanges)
                    : T.inspector.noNumbers}
              </Button>
            </SectionActions>
          )}
        </Section>
      )}
      {!hasTranslation(sourceLang) ? (
        <Section title={T.inspector.translation}>
          <Hint>{T.inspector.noTranslation(langName(sourceLang))}</Hint>
        </Section>
      ) : (
        <Section title={T.inspector.translation}>
          <Hint>{T.inspector.translationHint(sourceLang.toUpperCase(), targetLang.toUpperCase())}</Hint>
          <RowGroup>
            <RowLabel>{T.inspector.targetLang}</RowLabel>
            <Select<TranslationLang>
              label={T.inspector.targetLangLabel}
              value={targetLang}
              options={targetOptions}
              onChange={onTargetLang}
              disabled={!!translating || running}
              render={(o) => <span className={OPT_TITLE}>{o.label}</span>}
            />
          </RowGroup>
          {route.length > 1 && (
            <Hint>{T.inspector.viaEnglish(langName(sourceLang), LANG_NAMES[targetLang])}</Hint>
          )}
          {translating && <Progress {...translating} />}
          {translate.status === "error" && <Hint>{T.inspector.translateFailed} {translate.message}</Hint>}
          {translation && translationStale && translate.status === "idle" && (
            <Hint>{T.inspector.translationStale}</Hint>
          )}
          <SectionActions>
            {translating ? (
              <Button onClick={onCancelTranslate}>{T.inspector.stop}</Button>
            ) : (
              <Button
                variant={translation && !translationStale ? "default" : "primary"}
                disabled={!canTranslate || running}
                onClick={onTranslate}
              >
                {translation && translationLang === targetLang ? T.inspector.retranslate : T.inspector.translateTo(LANG_NAMES[targetLang])}
              </Button>
            )}
          </SectionActions>
          <Hint>
            {route.map((pair, i) => (
              <span key={pair}>
                {i > 0 && ", "}
                <a href={`https://huggingface.co/Helsinki-NLP/${MT_PACKS[pair].dir}`}>{MT_PACKS[pair].dir}</a>
              </span>
            ))}{" "}
            {T.inspector.mtCredit}
          </Hint>
        </Section>
      )}
      <Section title={T.inspector.model}>
        <dl className="m-0 grid grid-cols-[88px_1fr] gap-x-2.5 gap-y-1.5 text-[12.5px] [&_dd]:m-0 [&_dt]:text-fg-3">
          <dt>{T.inspector.model}</dt>
          <dd>
            <a href={info.link}>{info.spec}</a>
            {info.engine === "seda"
              ? T.inspector.turkish
              : info.engine === "duyu"
                ? T.inspector.turkishEnglish
                : T.inspector.multilingual(videoLang === "auto" ? T.inspector.detectsItself : T.inspector.chosen(choiceName(videoLang)))}
          </dd>
          <dt>{T.inspector.runsOn}</dt>
          <dd>
            {engine.phase === "ready"
              ? engine.provider === "webgpu"
                ? `WebGPU${engine.gpu ? `, ${engine.gpu}` : ""}`
                : T.inspector.cpu
              : T.inspector.notLoaded}
          </dd>
          <dt>{T.inspector.privacy}</dt>
          <dd>{T.inspector.privacyNote}</dd>
        </dl>
        <Hint>
          {info.engine === "seda" && T.inspector.spelledNumbers}
          {info.id === "mihu" && "Powered by mihu. "}
          {T.inspector.clickToSeek}
        </Hint>
      </Section>
    </div>
  );
}
