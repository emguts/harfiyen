import type { Project } from "../../lib/projectStore";
import type { EngineState, Job } from "../../lib/useTranscriber";
import type { ModelId, ModelInfo } from "../../models";
import { Dropzone } from "../Dropzone";
import { IconMic, IconSound } from "../icons";
import { MenuTitle } from "../Menu";
import { ProjectList } from "../ProjectsMenu";
import { Button, LinkButton } from "../ui";
import { T } from "../../i18n";
import { modelSize } from "../../lib/modelText";

/** Welcome-screen buttons: long file names are cut; full width on phones. */
const DROP_BTN = "min-w-0 max-w-full truncate max-[480px]:h-11 max-[480px]:w-full [&_svg]:mr-1.5";

export function ViewerDropzone({
  needsMedia,
  dragging,
  pendingHandle,
  current,
  job,
  saved,
  liveWaiting,
  micBlocked,
  cachedModels,
  model,
  chosen,
  offline,
  engine,
  onAllowHandle,
  onPickFile,
  onStopLive,
  onGoLive,
  onOpenTextDub,
  onPrepare,
  onOpenProject,
  onDeleteProject,
}: {
  needsMedia: boolean;
  dragging: boolean;
  pendingHandle: FileSystemFileHandle | null;
  current: Project | null;
  job: Job | null;
  saved: Project[];
  liveWaiting: boolean;
  micBlocked: string | null;
  cachedModels: ReadonlySet<ModelId>;
  model: ModelId;
  chosen: ModelInfo;
  offline: boolean;
  engine: EngineState;
  onAllowHandle: () => void;
  onPickFile: () => void;
  onStopLive: () => void;
  onGoLive: () => void;
  onOpenTextDub: () => void;
  onPrepare: () => void;
  onOpenProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
}) {
  if (needsMedia) {
    return (
      <Dropzone
        title={
          dragging
            ? T.welcome.dropToLink
            : pendingHandle
              ? T.welcome.oneClickLeft
              : T.welcome.pickMedia
        }
        text={
          pendingHandle
            ? T.welcome.restoredAsk
            : current?.media
              ? T.welcome.restoredPick
              : T.welcome.subtitlesLoaded
        }
        actions={
          pendingHandle ? (
            <>
              <Button variant="primary" size="lg" className={DROP_BTN} onClick={onAllowHandle} title={pendingHandle.name}>
                {T.welcome.openNamed(pendingHandle.name)}
              </Button>
              <Button size="lg" className={DROP_BTN} onClick={onPickFile}>
                {T.welcome.pickOther}
              </Button>
            </>
          ) : (
            <Button variant="primary" size="lg" className={DROP_BTN} onClick={onPickFile} title={current?.media?.name}>
              {current?.media ? T.welcome.pickNamed(current.media.name) : T.welcome.pickFile}
            </Button>
          )
        }
        fine={T.welcome.dragToo}
      />
    );
  }

  return (
    <Dropzone
      title={dragging ? T.welcome.dropToStart : T.welcome.openMedia}
      text={T.welcome.intro}
      actions={
        <>
          <Button variant="primary" size="lg" className={DROP_BTN} onClick={onPickFile}>
            {T.welcome.openFile}
          </Button>
          {liveWaiting ? (
            <Button size="lg" className={DROP_BTN} onClick={onStopLive} title={T.record.cancelWaiting}>
              {T.welcome.cancelWaiting}
            </Button>
          ) : (
            <Button
              size="lg"
              className={DROP_BTN}
              onClick={onGoLive}
              disabled={!!micBlocked}
              title={micBlocked ?? undefined}
            >
              <IconMic /> {T.welcome.startMic}
            </Button>
          )}
          <Button size="lg" className={DROP_BTN} onClick={onOpenTextDub}>
            <IconSound /> {T.welcome.speakText}
          </Button>
        </>
      }
      fine={
        <>
          {T.welcome.formats}{" "}
          {cachedModels.has(model) ? (
            <>{T.welcome.modelReady(chosen.name)}</>
          ) : offline ? (
            <>{T.welcome.offlineMissing(chosen.name)}</>
          ) : (
            <>
              {T.welcome.firstDownload(modelSize(chosen), chosen.name)}
              {engine.phase === "idle" && (
                <>
                  {" "}
                  <LinkButton onClick={onPrepare}>{T.welcome.downloadNow}</LinkButton>
                </>
              )}
            </>
          )}{" "}
          {T.welcome.mcpBefore}{" "}
          <a
            className="text-wave-played underline underline-offset-[0.18em]"
            href="https://harfiyen.dev/mcp/"
            target="_blank"
            rel="noopener noreferrer"
          >
            {T.welcome.mcpLink}
          </a>{" "}
          {T.welcome.mcpAfter}
        </>
      }
    >
      {!job && saved.length > 0 && (
        <div className="mt-2.5 grid w-full gap-0.5 border-t border-line pt-3 text-left">
          <MenuTitle>{T.projects.recent}</MenuTitle>
          <ProjectList projects={saved} onOpen={onOpenProject} onDelete={onDeleteProject} limit={3} />
        </div>
      )}
    </Dropzone>
  );
}
