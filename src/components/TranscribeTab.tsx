import { useMemo, type ComponentProps } from "react";
import type { DecodingMethod, LangChoice } from "../engine";
import { isMtLang, MT_LANGS } from "../engine/languages";
import type { Cue } from "../lib/cues";
import type { JumpCut } from "../lib/cuts";
import type { FixId } from "../lib/fixes";
import { choiceName, hasTranslation, LANG_NAMES, langName } from "../lib/lang";
import { writeNumbers, type NumberMode } from "../lib/numbers";
import type { CheckProfileId } from "../lib/subtitleCheck";
import type { TranslationLang } from "../lib/translation";
import type { EngineState, Job } from "../lib/useTranscriber";
import { translateProgress, type TranslateState } from "../lib/useTranslator";
import { modelInfo, MT_PACKS, mtRoute, type ModelId } from "../models";
import { STUDIO } from "./CaptionStudio";
import { CheckSection } from "./CheckSection";
import { Progress } from "./Indicators";
import { JumpCutSection, type JumpCutSummary } from "./JumpCutSection";
import { MethodPicker, methodTitle } from "./MethodPicker";
import { OPT, OPT_NOTE, OPT_TEXT, OPT_TITLE, Select, type Option } from "./Select";
import { SpeakersSection } from "./SpeakersSection";
import { TimingSection } from "./TimingSection";
import { Button, Hint, Row, RowGroup, RowLabel, Section, SectionActions, Switch } from "./ui";
import { VideoLang } from "./VideoLang";

// Each option shows its result rather than its rule.
const NUMBER_MODES: { value: NumberMode; label: string; sample: string }[] = [
  {
    value: "rule",
    label: "Kurala göre",
    sample: "Saat 15.30'da 15 kişi geldi, üç kişi kaldı.",
  },
  {
    value: "all",
    label: "Hepsi rakamla",
    sample: "Saat 15.30'da 15 kişi geldi, 3 kişi kaldı.",
  },
  {
    value: "keep",
    label: "Dokunma",
    sample: "Sayılara dokunulmaz. Önceki düzenleme ⌘Z ile geri alınır.",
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
      ? "Yazıya dök"
      : !differs
        ? "Yeniden yazıya dök"
        : otherLang
          ? videoLang === "auto"
            ? "Dili kendisi bularak yeniden dök"
            : `${choiceName(videoLang)} olarak yeniden dök`
          : model !== job.model
            ? `${info.name} ile yeniden dök`
            : `${methodTitle(method)} ile yeniden dök`;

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
      <Section title="Dil">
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
          <Hint>
            Videoda konuşulan dil. Otomatik ve Türkçe dışındaki dilleri yalnızca Whisper anlar; seçince model Whisper'a
            geçer. Ana diller dışındakilerde sonuç daha çok hata içerebilir.
          </Hint>
        )}
      </Section>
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
      <Section title="Doğruluk">
        {info.id === "seda" ? (
          <MethodPicker value={method} onChange={onMethod} disabled={running} />
        ) : info.id === "mihu" ? (
          <Hint>
            {info.name} sesi 0,32 saniyelik parçalarla çok yollu aramayla işler; kelimeler konuşurken gelir. Model
            seçimi üst çubukta.
          </Hint>
        ) : (
          <Hint>
            {info.name} sesi {info.engine === "duyu" ? "12–15" : "30"} saniyelik parçalar hâlinde işler; kelimeler her
            parça bitince gelir. Model seçimi üst çubukta.
          </Hint>
        )}
        {job && (
          <SectionActions>
            {running ? (
              <Button onClick={onCancel}>Durdur</Button>
            ) : onResume ? (
              <>
                <Button variant="primary" onClick={onResume}>
                  Devam et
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
        <Section title="Noktalama ve büyük harf">
          <Row>
            <RowLabel wide>Otomatik ekle</RowLabel>
            <Switch checked={autoPunct} onChange={(e) => onAutoPunct(e.target.checked)} />
          </Row>
          <Hint>
            Döküm bitince nokta, virgül ve soru işareti eklenir; cümle başları ve özel adlar büyük harfle yazılır
            ("İstanbul'da"). ⌘Z ile geri alınır. İlk kullanımda yaklaşık 30 MB model indirilir.
          </Hint>
          {/* Not on a Whisper transcript: it would replace Whisper's own punctuation with a weaker one. */}
          {sedaJob && (
            <SectionActions>
              <Button disabled={running || punctBusy || !job.words.length} onClick={onPunctuate}>
                {punctBusy ? "Ekleniyor…" : "Şimdi uygula"}
              </Button>
            </SectionActions>
          )}
        </Section>
      )}
      {/* The number rules are Turkish. */}
      {numbersApply && (
        <Section title="Sayı yazımı">
          <Select<NumberMode>
            label="Sayı yazımı"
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
              ' Döküm bitince her modelde uygulanır; tarih ve saat hep rakamla yazılır ("23 Nisan", "saat 15.30"). ⌘Z ile geri alınır.'}
          </Hint>
          {job && numberMode !== "keep" && (
            <SectionActions>
              <Button disabled={running || !numberChanges} onClick={onNumbers}>
                {running
                  ? "Şimdi uygula"
                  : numberChanges
                    ? `${numberChanges} sayıyı düzenle`
                    : "Değişecek sayı yok"}
              </Button>
            </SectionActions>
          )}
        </Section>
      )}
      {!hasTranslation(sourceLang) ? (
        <Section title="Çeviri">
          <Hint>
            Çeviri Türkçe, İngilizce, Almanca, Fransızca, İspanyolca ve Rusça arasında yapılır; bu transkript{" "}
            {langName(sourceLang)}. Altyazı, dışa aktarma ve video transkriptin kendi dilinde olur.
          </Hint>
        </Section>
      ) : (
        <Section title="Çeviri">
          <Hint>
            Transkript cümle cümle çevrilir; her cümle aslının zamanında görünür. Transkriptin üstündeki{" "}
            {sourceLang.toUpperCase()} / {targetLang.toUpperCase()} ile altyazı, dışa aktarma ve video için dil
            seçilir; çeviri de düzenlenebilir. İlk kullanımda dil çiftinin modeli indirilir (Türkçe çiftleri yaklaşık
            360 MB, diğerleri yaklaşık 135 MB).
          </Hint>
          <RowGroup>
            <RowLabel>Hedef dil</RowLabel>
            <Select<TranslationLang>
              label="Çeviri dili"
              value={targetLang}
              options={targetOptions}
              onChange={onTargetLang}
              disabled={!!translating || running}
              render={(o) => <span className={OPT_TITLE}>{o.label}</span>}
            />
          </RowGroup>
          {route.length > 1 && (
            <Hint>
              {langName(sourceLang)} ile {LANG_NAMES[targetLang]} arasında doğrudan model yok: çeviri İngilizce
              üzerinden iki adımda yapılır, biraz daha çok hata içerebilir.
            </Hint>
          )}
          {translating && <Progress {...translating} />}
          {translate.status === "error" && <Hint>Çevrilemedi: {translate.message}</Hint>}
          {translation && translationStale && translate.status === "idle" && (
            <Hint>
              Transkript çeviriden sonra değişti. Yeniden çevirirsen çeviride yaptığın düzeltmeler gider (⌘Z ile geri
              gelir).
            </Hint>
          )}
          <SectionActions>
            {translating ? (
              <Button onClick={onCancelTranslate}>Durdur</Button>
            ) : (
              <Button
                variant={translation && !translationStale ? "default" : "primary"}
                disabled={!canTranslate || running}
                onClick={onTranslate}
              >
                {translation && translationLang === targetLang ? "Yeniden çevir" : `Çevir: ${LANG_NAMES[targetLang]}`}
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
            (Helsinki-NLP, CC-BY 4.0), bu bilgisayarda çalışır. Yemek adları, özel adlar ve argo yanlış çevrilebilir;
            paylaşmadan önce göz at.
          </Hint>
        </Section>
      )}
      <Section title="Model">
        <dl className="m-0 grid grid-cols-[88px_1fr] gap-x-2.5 gap-y-1.5 text-[12.5px] [&_dd]:m-0 [&_dt]:text-fg-3">
          <dt>Model</dt>
          <dd>
            <a href={info.link}>{info.spec}</a>
            {info.engine === "seda"
              ? ", Türkçe"
              : info.engine === "duyu"
                ? ", Türkçe ve İngilizce (Türkçe seçili)"
                : `, çok dilli (${videoLang === "auto" ? "dili kendisi buluyor" : `${choiceName(videoLang)} seçili`})`}
          </dd>
          <dt>Çalıştığı yer</dt>
          <dd>
            {engine.phase === "ready"
              ? engine.provider === "webgpu"
                ? `WebGPU${engine.gpu ? `, ${engine.gpu}` : ""}`
                : "İşlemci (WASM)"
              : "Henüz yüklenmedi"}
          </dd>
          <dt>Gizlilik</dt>
          <dd>Ses ve video bu bilgisayardan çıkmaz.</dd>
        </dl>
        <Hint>
          {info.engine === "seda" && 'Sayılar yazıyla gelir ("bin dokuz yüz yirmi üç"). '}
          {info.id === "mihu" && "Powered by mihu. "}
          Bir kelimeye tıklayınca kayıt o ana atlar.
        </Hint>
      </Section>
    </div>
  );
}
