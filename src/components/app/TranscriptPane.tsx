import { Suspense, type ComponentProps } from "react";
import type { LangChoice, Word } from "../../engine";
import type { JumpCut } from "../../lib/cuts";
import { clock, duration as fmtDuration } from "../../lib/format";
import { choiceName, langName } from "../../i18n/langNames";
import { T } from "../../i18n";
import type { LinePos } from "../../lib/lineStyle";
import type { Translation, TranslationLang } from "../../lib/translation";
import type { Player } from "../../lib/usePlayer";
import type { EngineState, Job, TimeRange } from "../../lib/useTranscriber";
import { modelInfo, type ModelInfo } from "../../models";
import type { TapPlayback } from "../AlignBar";
import { FindBar, type Find } from "../FindBar";
import { IconAlignText, IconSearch, IconUndo } from "../icons";
import { SideBySide } from "../SideBySide";
import { Transcript } from "../Transcript";
import { Button, EmptyNote, IconButton, Pane, PaneBody, PaneHead, PaneMeta, PaneTitle } from "../ui";
import { VideoLang } from "../VideoLang";
import { lazyNamed } from "../LazyPanel";

// The align window (paste lyrics or a script, tap along) is fetched when it is first opened.
const AlignBar = lazyNamed(() => import("../AlignBar"), "AlignBar");

/** TR / EN in the transcript pane's head. */
const LANG_BTN =
  "h-5 rounded-[4px] border-0 bg-transparent px-1.5 text-[10.5px] font-semibold tracking-[0.02em] text-fg-3 hover:not-disabled:text-fg aria-pressed:bg-raised aria-pressed:text-fg-strong disabled:opacity-45";

export function TranscriptPane({
  job,
  engine,
  words,
  shown,
  liveWords,
  translation,
  translated,
  sideActive,
  sourceLang,
  lang,
  editable,
  canUndo,
  onUndo,
  setShowEn,
  setSideBySide,
  aligning,
  canAlign,
  setAligning,
  alignDraft,
  setAlignDraft,
  alignLineCount,
  refineIssue,
  alignProgress,
  tapPlayback,
  onAlign,
  onPlaceLines,
  onTaps,
  find,
  found,
  commitWords,
  otherModel,
  otherLang,
  chosen,
  videoLang,
  onChooseVideoLang,
  music,
  onMusic,
  vocals,
  onVocals,
  langIssue,
  onTranscribeJob,
  trim,
  player,
  onEditSource,
  onEditTarget,
  speakerNames,
  onSpeaker,
  jumpCut,
  spanStart,
  canCutFromText,
  canBleep,
  cutSummary,
  edits,
}: {
  job: Job | null;
  engine: EngineState;
  words: Word[];
  shown: Word[];
  liveWords: Word[];
  translation: Translation | undefined;
  translated: boolean;
  sideActive: boolean;
  sourceLang: string;
  lang: string;
  editable: boolean;
  canUndo: boolean;
  onUndo: () => void;
  setShowEn: (en: boolean) => void;
  setSideBySide: (on: boolean) => void;
  aligning: boolean;
  canAlign: boolean;
  setAligning: (on: boolean) => void;
  alignDraft: string;
  setAlignDraft: (t: string) => void;
  alignLineCount: number;
  refineIssue: string | null;
  alignProgress: { done: number; total: number } | null;
  tapPlayback: TapPlayback;
  onAlign: (text: string, lines: boolean, refine: boolean) => Promise<string | null>;
  onPlaceLines: (text: string, lines: boolean, asTranslation?: TranslationLang) => string | null;
  onTaps: (text: string, lines: boolean, taps: number[], refine: boolean) => Promise<string | null>;
  find: Find;
  found: ComponentProps<typeof Transcript>["found"];
  commitWords: (next: Word[]) => void;
  otherModel: ModelInfo | null;
  otherLang: boolean;
  chosen: ModelInfo;
  videoLang: LangChoice;
  onChooseVideoLang: (l: LangChoice) => void;
  music: boolean;
  onMusic: (on: boolean) => void;
  vocals: boolean;
  onVocals: (on: boolean) => void;
  langIssue: string | null;
  onTranscribeJob: () => void;
  trim: TimeRange | null;
  player: Player;
  onEditSource: (first: number, count: number, text: string) => void;
  onEditTarget: (first: number, count: number, text: string, line: { start: number; end: number }) => void;
  speakerNames?: string[];
  onSpeaker: (start: number, end: number, speaker: number) => void;
  jumpCut: JumpCut;
  spanStart: number;
  canCutFromText: boolean;
  canBleep: boolean;
  cutSummary: { count: number; before: number; after: number } | null;
  edits: {
    onEdit: (first: number, count: number, text: string) => void;
    onRetime: (first: number, count: number, start: number, end: number) => void;
    onShiftSpan: (first: number, count: number, seconds: number) => void;
    onToggleWords: (indices: number[], force?: boolean) => void;
    onToggleGap: (index: number, force?: boolean) => void;
    onToggleAllFillers: () => void;
    onToggleAllGaps: () => void;
    onToggleBleep: (indices: number[], force?: boolean) => void;
    onSplitLine: (index: number) => void;
    onMergeLine: (nextFirst: number) => void;
    onResetLines: () => void;
    onToggleBreak: (index: number) => void;
    onClearBleeps: () => void;
    onLinePos: (indices: number[], pos: LinePos | undefined) => void;
    onWordColor: (indices: number[], color: string | undefined) => void;
  };
}) {
  return (
    <Pane side="left" label="Transkript">
      <PaneHead>
        <PaneTitle>{T.shell.transcript}</PaneTitle>
        {!translation && job && (
          <span
            className="mr-auto rounded-sm bg-well px-1.5 py-0.5 text-[10.5px] font-semibold tracking-[0.02em] text-fg-3"
            title={`${langName(sourceLang)} transkript`}
          >
            {sourceLang.toUpperCase()}
          </span>
        )}
        {translation && (
          <span
            className="mr-auto -my-1 flex gap-0.5 rounded-md border border-line-soft bg-well p-0.5"
            role="group"
            aria-label={T.shell.shownLang}
          >
            {[
              { en: false, label: sourceLang.toUpperCase(), title: T.shell.transcriptOf(langName(sourceLang)) },
              { en: true, label: translation.lang.toUpperCase(), title: T.shell.translationOf(langName(translation.lang)) },
            ].map((o) => (
              <button
                key={o.label}
                className={LANG_BTN}
                aria-pressed={!sideActive && translated === o.en}
                title={o.title}
                disabled={job?.status === "running"}
                onClick={() => {
                  setSideBySide(false);
                  setShowEn(o.en);
                }}
              >
                {o.label}
              </button>
            ))}
            <button
              className={`${LANG_BTN} whitespace-nowrap`}
              aria-pressed={sideActive}
              title={T.shell.sideBySideTip}
              disabled={job?.status === "running"}
              onClick={() => setSideBySide(true)}
            >
              {T.shell.sideBySide}
            </button>
          </span>
        )}
        {job && liveWords.length > 0 && <PaneMeta>{T.status.words(liveWords.length)}</PaneMeta>}
        {(canUndo || editable) && (
          <span className="-my-1 -mr-1 flex gap-0.5 self-center">
            {canAlign && (
              <IconButton
                className={aligning ? "bg-line text-fg" : ""}
                onClick={() => setAligning(!aligning)}
                aria-pressed={aligning}
                title={T.shell.alignTip}
                aria-label={T.shell.alignLabel}
              >
                <IconAlignText />
              </IconButton>
            )}
            {editable && (
              <IconButton
                className={found ? "bg-line text-fg" : ""}
                onClick={found ? find.close : find.show}
                aria-pressed={!!found}
                title={T.shell.findTip}
                aria-label={T.shell.findLabel}
              >
                <IconSearch />
              </IconButton>
            )}
            {canUndo && (
              <IconButton onClick={onUndo} title={T.shell.undoTip} aria-label={T.shell.undoLabel}>
                <IconUndo />
              </IconButton>
            )}
          </span>
        )}
      </PaneHead>
      {aligning && canAlign && (
        <Suspense fallback={null}>
          <AlignBar
            text={alignDraft}
            onText={setAlignDraft}
            lang={sourceLang}
            lineCount={alignLineCount}
            refineIssue={refineIssue}
            progress={alignProgress}
            playback={job?.file ? tapPlayback : null}
            onAlign={onAlign}
            onPlaceLines={onPlaceLines}
            onTaps={onTaps}
            onClose={() => setAligning(false)}
          />
        </Suspense>
      )}
      {found && (
        <FindBar
          find={find}
          words={shown}
          onReplace={commitWords}
          onGo={(m) => player.seek(shown[m.first].start)}
        />
      )}
      {(otherModel || otherLang) && job && (
        <div className="flex flex-none items-center gap-2.5 border-b border-line-soft bg-cini-wash px-3.5 py-2 text-[12px] text-fg-2">
          <span className="min-w-0 flex-1">
            {otherLang && job.options.lang === "auto"
              ? T.shell.madeWithAuto(modelInfo(job.model).name, langName(sourceLang))
              : T.shell.madeWith(modelInfo(job.model).name, otherLang ? langName(sourceLang) : null)}
          </span>
          <Button
            variant="primary"
            className="flex-none"
            disabled={!!langIssue}
            title={langIssue ?? undefined}
            onClick={onTranscribeJob}
          >
            {otherLang && videoLang === "auto"
              ? T.shell.redoWithAuto(chosen.name)
              : T.shell.redoWith(chosen.name, otherLang ? choiceName(videoLang) : null)}
          </Button>
        </div>
      )}
      <PaneBody>
        {job?.status === "idle" ? (
          <div className="grid gap-3 px-3.5 py-4">
            <p className="m-0 text-[12.5px] leading-[1.6] text-fg-2">
              {job.file
                ? T.shell.beforeTranscribing
                : T.shell.notTranscribed}
            </p>
            {job.file && (
              <p className="m-0 text-[12px] text-fg-3 tabular-nums">
                {trim
                  ? T.shell.selectedPart(clock(trim.start), clock(trim.end), fmtDuration(trim.end - trim.start))
                  : T.shell.wholeFile(player.duration ? fmtDuration(player.duration) : null)}
              </p>
            )}
            {job.file && (
              <VideoLang
                value={videoLang}
                onChange={onChooseVideoLang}
                music={music}
                onMusic={onMusic}
                vocals={vocals}
                onVocals={onVocals}
              />
            )}
            {job.file && langIssue && (
              <p className="m-0 text-[12px] leading-normal text-mercan-text">{langIssue}</p>
            )}
            <Button
              variant="primary"
              className="justify-self-start"
              disabled={!job.file || !!langIssue}
              onClick={onTranscribeJob}
            >
              {trim ? T.shell.transcribePart : T.shell.transcribe}
            </Button>
          </div>
        ) : job && sideActive && translation && job.status !== "running" ? (
          <SideBySide
            source={words}
            target={translation.words}
            sourceLabel={sourceLang.toUpperCase()}
            targetLabel={translation.lang.toUpperCase()}
            time={player.time}
            subscribeTime={player.subscribeTime}
            getTime={player.getTime}
            playing={player.playing}
            onSeek={player.seek}
            onEditSource={editable ? onEditSource : undefined}
            onEditTarget={editable ? onEditTarget : undefined}
          />
        ) : job ? (
          <Transcript
            words={shown}
            tentative={translated ? [] : job.tentative}
            lang={lang}
            running={job.status === "running"}
            waiting={job.status === "running" && !job.live && engine.phase !== "ready" && engine.phase !== "error"}
            time={player.time}
            subscribeTime={player.subscribeTime}
            getTime={player.getTime}
            playing={player.playing}
            onSeek={player.seek}
            onEdit={editable ? edits.onEdit : undefined}
            onRetime={editable ? edits.onRetime : undefined}
            onShift={editable ? edits.onShiftSpan : undefined}
            found={found}
            speakerNames={speakerNames}
            onSpeaker={editable ? onSpeaker : undefined}
            jumpCut={jumpCut}
            spanStart={spanStart}
            onToggleWords={canCutFromText ? edits.onToggleWords : undefined}
            onBatchCommit={canCutFromText ? edits.onToggleWords : undefined}
            onToggleGap={canCutFromText ? edits.onToggleGap : undefined}
            onToggleAllFillers={canCutFromText ? edits.onToggleAllFillers : undefined}
            onToggleAllGaps={canCutFromText ? edits.onToggleAllGaps : undefined}
            onToggleBleep={canBleep ? edits.onToggleBleep : undefined}
            onSplitLine={editable ? edits.onSplitLine : undefined}
            onMergeLine={editable ? edits.onMergeLine : undefined}
            onResetLines={editable ? edits.onResetLines : undefined}
            onToggleBreak={editable ? edits.onToggleBreak : undefined}
            onClearBleeps={canBleep ? edits.onClearBleeps : undefined}
            onLinePos={editable ? edits.onLinePos : undefined}
            onWordColor={editable ? edits.onWordColor : undefined}
            cutSummary={cutSummary}
          />
        ) : (
          <EmptyNote>{T.shell.emptyTranscript}</EmptyNote>
        )}
      </PaneBody>
    </Pane>
  );
}
