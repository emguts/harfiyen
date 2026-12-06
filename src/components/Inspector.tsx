import { Suspense, useState, type ComponentProps, type RefObject } from "react";
import type { CaptionSettings } from "../captions/style";
import type { GroundPreview } from "../lib/groundPreview";
import type { DubState, PreviewState, Voice } from "../lib/useDubber";
import { ErrorBoundary } from "./ErrorBoundary";
import { lazyNamed, PanelFallback } from "./LazyPanel";
import type { TranscribeTabProps } from "./TranscribeTab";
import type { DubPanel as DubPanelType } from "./DubPanel";
import type { FacesSection as FacesSectionType } from "./FacesSection";
import type { TemplateSection as TemplateSectionType } from "./Templates";
import { Pane, PaneBody } from "./ui";
import { T } from "../i18n";

// Each tab's studio is fetched when the tab is first shown.
const CaptionStudio = lazyNamed(() => import("./CaptionStudio"), "CaptionStudio");
const SceneStudio = lazyNamed(() => import("./SceneStudio"), "SceneStudio");
const DubPanel = lazyNamed(() => import("./DubPanel"), "DubPanel");
const TemplateSection = lazyNamed(() => import("./Templates"), "TemplateSection");
const FacesSection = lazyNamed(() => import("./FacesSection"), "FacesSection");
const TranscribeTab = lazyNamed(() => import("./TranscribeTab"), "TranscribeTab");

const TAB =
  "h-[26px] flex-1 rounded-[5px] border-0 bg-transparent text-[12px] font-medium tracking-[-0.01em] text-fg-2 transition-all duration-150 ease-[ease] hover:not-aria-selected:text-fg aria-selected:bg-raised aria-selected:font-[550] aria-selected:text-fg-strong aria-selected:shadow-[0_1px_3px_var(--shadow-pop),inset_0_1px_0_var(--tint)]";

export type InspectorTab = "captions" | "scene" | "transcribe" | "dub";

const TABS: { id: InspectorTab; label: string }[] = [
  { id: "captions", label: T.inspector.tabCaptions },
  { id: "scene", label: T.inspector.tabScene },
  { id: "transcribe", label: T.inspector.tabText },
  { id: "dub", label: T.inspector.tabDub },
];

export type InspectorProps = TranscribeTabProps & {
  settings: CaptionSettings;
  /** The project's ground, behind the style cards. */
  ground?: GroundPreview;
  onSettings: (s: CaptionSettings) => void;
  burning: boolean;
  dub: DubState;
  dubStale: boolean;
  canDub: boolean;
  onDub: () => void;
  onCancelDub: () => void;
  dubOn: boolean;
  onDubOn: (on: boolean) => void;
  /** How loud the file's own sound stays under the dub. */
  dubOriginal: number;
  onDubOriginal: (v: number) => void;
  /** Shows the line of the dub that runs past the end. */
  onDubOverflow: () => void;
  /** Lengthens the trim so the dub fits; null when that is not possible. */
  onExtendTrim: (() => void) | null;
  dubName: string;
  voice: Voice;
  onVoice: (v: Voice) => void;
  preview: PreviewState;
  onListen: (speaker?: number) => void;
  speakerVoices: ComponentProps<typeof DubPanelType>["speakerVoices"];
  /** The dub needs the translation first: it is made, then read. */
  canTranslateDub: boolean;
  onTranslateDub: () => void;
  /** How many words are censored (bleeped). */
  bleepCount?: number;
  /** Finding the faces of the video. */
  faces: ComponentProps<typeof FacesSectionType>;
  /** The user's templates, at the top of the captions tab. */
  templates: ComponentProps<typeof TemplateSectionType>;
  /** The language of the captions shown. */
  captionLang: string;
  tab?: InspectorTab;
  onTab?: (t: InspectorTab) => void;
  textMode?: boolean;
  customText?: string;
  onCustomText?: (text: string) => void;
  textRef?: RefObject<HTMLTextAreaElement | null>;
  audioOnly?: boolean;
};

export function Inspector(props: InspectorProps) {
  const {
    settings,
    ground,
    onSettings,
    burning,
    dub,
    dubStale,
    canDub,
    onDub,
    onCancelDub,
    dubOn,
    onDubOn,
    dubOriginal,
    onDubOriginal,
    onDubOverflow,
    onExtendTrim,
    dubName,
    voice,
    onVoice,
    preview,
    onListen,
    speakerVoices,
    translate,
    translation,
    translationLang,
    translationStale,
    onCancelTranslate,
    canTranslateDub,
    onTranslateDub,
    sourceLang,
    bleepCount,
    speakers,
    faces,
    templates,
    captionLang,
    tab: controlledTab,
    onTab,
    textMode,
    customText,
    onCustomText,
    textRef,
    audioOnly = false,
  } = props;

  const [innerTab, setInnerTab] = useState<InspectorTab>("captions");
  const tab = controlledTab ?? innerTab;
  const setTab = onTab ?? setInnerTab;

  return (
    <Pane side="right">
      <div
        className="mx-3 mt-2.5 mb-1.5 flex gap-0.5 rounded-lg border border-line-soft bg-well p-0.75"
        role="tablist"
      >
        {TABS.map((t) => (
          <button
            key={t.id}
            className={TAB}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <PaneBody>
        {/* Keyed by tab: a tab that failed is tried again when it is opened again. */}
        <ErrorBoundary key={tab}>
          <Suspense fallback={<PanelFallback />}>
            {tab === "captions" ? (
              <CaptionStudio
                settings={settings}
                ground={ground}
                onChange={onSettings}
                disabled={burning}
                lang={captionLang}
                onScene={() => setTab("scene")}
                speakerCount={speakers.speakers?.names.length}
                bleepCount={bleepCount}
                hasFaces={!!faces.faces?.tracks.length}
              >
                <TemplateSection {...templates} />
              </CaptionStudio>
            ) : tab === "scene" ? (
              <SceneStudio
                settings={settings}
                ground={ground}
                onChange={onSettings}
                onCaptions={() => setTab("captions")}
                video={!audioOnly}
                disabled={burning}
              >
                {!audioOnly && <FacesSection {...faces} />}
              </SceneStudio>
            ) : tab === "dub" ? (
              <DubPanel
                state={dub}
                stale={dubStale}
                canDub={canDub}
                busy={burning}
                onDub={onDub}
                onCancel={onCancelDub}
                on={dubOn}
                onOn={onDubOn}
                original={dubOriginal}
                onOriginal={onDubOriginal}
                onOverflow={onDubOverflow}
                onExtendTrim={onExtendTrim}
                fileName={dubName}
                voice={voice}
                onVoice={onVoice}
                preview={preview}
                onListen={onListen}
                speakerVoices={speakerVoices}
                translation={translation}
                translationLang={translationLang}
                sourceLang={sourceLang}
                translationStale={translationStale}
                translate={translate}
                canTranslateDub={canTranslateDub}
                onTranslateDub={onTranslateDub}
                onCancelTranslate={onCancelTranslate}
                textMode={textMode}
                customText={customText}
                onCustomText={onCustomText}
                textRef={textRef}
              />
            ) : (
              <TranscribeTab {...props} />
            )}
          </Suspense>
        </ErrorBoundary>
      </PaneBody>
    </Pane>
  );
}
