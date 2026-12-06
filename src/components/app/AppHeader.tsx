import { Suspense, useState, type ComponentProps, type RefObject } from "react";
import type { CaptionSettings } from "../../captions/style";
import type { Word } from "../../engine";
import type { Project } from "../../lib/projectStore";
import { ACCEPT } from "../../lib/useProjectLifecycle";
import { shortCount } from "../../lib/useStars";
import type { Job } from "../../lib/useTranscriber";
import type { BurnState } from "../../lib/useBurner";
import type { SourceInfo, VideoOutput } from "../../lib/videoOutput";
import { modelInfo } from "../../models";
import { IconGitHub, IconOpen, IconSettings, IconStar } from "../icons";
import { ModelMenu, type ModelProps } from "../ModelMenu";
import { MoreMenu } from "../MoreMenu";
import { ProjectName, ProjectsMenu } from "../ProjectsMenu";
import { ProviderMenu, type ProviderProps } from "../ProviderMenu";
import { lazyNamed } from "../LazyPanel";
import { TbLabel, toolbarButton } from "../ui";
import type { SettingsSection } from "../Settings";
import { T } from "../../i18n";

// Fetched when first needed: the menu once a file is open, the settings once they are opened.
const ExportMenu = lazyNamed(() => import("../ExportMenu"), "ExportMenu");
const Settings = lazyNamed(() => import("../Settings"), "Settings");

export function AppHeader({
  picker,
  pickFile,
  openFile,
  saved,
  current,
  saveable,
  title,
  onOpenProject,
  onDeleteProject,
  onNewProject,
  onExportProject,
  onRenameProject,
  job,
  exportProps,
  modelProps,
  providerProps,
  stars,
  settingsOpen,
  settingsAt,
  onSettingsOpen,
  busy,
}: {
  picker: RefObject<HTMLInputElement | null>;
  pickFile: () => void;
  openFile: (f: File) => void;
  saved: Project[];
  current: Project | null;
  saveable: boolean;
  title: string;
  onOpenProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onNewProject: () => void;
  onExportProject: () => void;
  onRenameProject: (id: string, name: string) => void;
  job: Job | null;
  exportProps: {
    words: Word[];
    captionSettings: CaptionSettings;
    speakers?: string[];
    baseName: string;
    videoName: string;
    captions: boolean;
    kinetic: boolean;
    photo: "image" | "video" | null;
    isVideo: boolean;
    burn: BurnState;
    output: VideoOutput;
    onOutput: (o: VideoOutput) => void;
    source: SourceInfo | null;
    onBurn: () => void;
    onCancelBurn: () => void;
    onResetBurn: () => void;
  };
  modelProps: ModelProps;
  providerProps: ProviderProps;
  stars: number | null;
  settingsOpen: boolean;
  /** The section Settings opens at; undefined: where it was left. */
  settingsAt?: SettingsSection;
  onSettingsOpen: (open: boolean) => void;
  /** Work going on that a change of language would interrupt. */
  busy: boolean;
}) {
  // Kept once opened, so the dialog closes as it did and keeps its section.
  const [settingsUsed, setSettingsUsed] = useState(settingsOpen);
  if (settingsOpen && !settingsUsed) setSettingsUsed(true);

  const exportMenuProps: ComponentProps<typeof ExportMenu> | null = job
    ? {
        ...exportProps,
        meta: {
          file: title,
          model: modelInfo(job.model).spec,
          ...(job.model === "seda" && { method: job.options.method }),
        },
        complete: job.status === "done",
        canBurn: !!job.file,
      }
    : null;

  return (
    <>
      {/* On phones only the title may shrink; buttons keep their size. */}
      <header className="flex items-center gap-2 border-b border-line-soft bg-pane pr-3 pl-3.5 select-none max-[860px]:h-11 max-[860px]:gap-1.5 max-[860px]:px-2.5 max-[860px]:*:shrink-0">
        <h1 className="m-0 mr-2.5 flex items-center max-[480px]:mr-1">
          <picture className="light:hidden">
            <source media="(max-width: 860px)" srcSet={`${import.meta.env.BASE_URL}brand/harfiyen-mark-light.png`} />
            <img
              className="block h-5 w-auto drop-shadow-[0_1px_2px_rgba(0,0,0,0.3)]"
              src={`${import.meta.env.BASE_URL}brand/harfiyen-logo-light.png`}
              alt="Harfiyen"
            />
          </picture>
          <picture className="hidden light:block">
            <source media="(max-width: 860px)" srcSet={`${import.meta.env.BASE_URL}brand/harfiyen-mark.png`} />
            <img className="block h-5 w-auto" src={`${import.meta.env.BASE_URL}brand/harfiyen-logo.png`} alt="Harfiyen" />
          </picture>
        </h1>
        <a
          className="-ml-1.5 mr-2 text-[11px] tabular-nums text-fg-3 no-underline hover:text-fg-2 max-[480px]:hidden"
          href="https://github.com/ozcancelik/harfiyen/blob/main/CHANGELOG.md"
          target="_blank"
          rel="noopener noreferrer"
          title={T.shell.whatsNew}
        >
          v{__APP_VERSION__}
        </a>
        <button className={toolbarButton({ compact: true })} onClick={pickFile} title={T.shell.openFile}>
          <IconOpen /> <TbLabel>{T.shell.openFile}</TbLabel>
        </button>
        <ProjectsMenu
          projects={saved}
          currentId={current?.id}
          canExport={saveable}
          onOpen={onOpenProject}
          onDelete={onDeleteProject}
          onNew={onNewProject}
          onExport={onExportProject}
          onImport={pickFile}
        />
        <input
          ref={picker}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) openFile(f);
            e.target.value = "";
          }}
        />
        <ProjectName
          key={current?.id}
          title={title}
          onRename={current ? (n) => onRenameProject(current.id, n) : undefined}
        />
        {exportMenuProps && (
          <Suspense fallback={null}>
            <ExportMenu {...exportMenuProps} />
          </Suspense>
        )}
        <div className="max-[480px]:hidden">
          <ModelMenu {...modelProps} />
        </div>
        <div className="max-[480px]:hidden">
          <ProviderMenu {...providerProps} />
        </div>
        <button
          className={`${toolbarButton({ compact: true })} max-[480px]:hidden`}
          onClick={() => onSettingsOpen(true)}
          title={T.common.settings}
        >
          <IconSettings /> <TbLabel>{T.common.settings}</TbLabel>
        </button>
        <a
          className={`${toolbarButton({ compact: true })} max-[480px]:hidden`}
          href="https://github.com/ozcancelik/harfiyen"
          target="_blank"
          rel="noopener noreferrer"
          title={T.shell.star}
          aria-label={T.shell.star}
        >
          <IconGitHub />{" "}
          {stars !== null ? (
            <TbLabel>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <IconStar />
                {shortCount(stars)}
              </span>
            </TbLabel>
          ) : (
            <TbLabel>GitHub</TbLabel>
          )}
        </a>
        <div className="hidden max-[480px]:block">
          <MoreMenu model={modelProps} provider={providerProps} onSettings={() => onSettingsOpen(true)} />
        </div>
      </header>
      {settingsUsed && (
        <Suspense fallback={null}>
          <Settings open={settingsOpen} at={settingsAt} onClose={() => onSettingsOpen(false)} busy={busy} />
        </Suspense>
      )}
    </>
  );
}
