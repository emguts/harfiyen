import type { Project } from "../../lib/projectStore";
import type { EngineState, Job } from "../../lib/useTranscriber";
import type { ModelId, ModelInfo } from "../../models";
import { Dropzone } from "../Dropzone";
import { IconMic, IconSound } from "../icons";
import { MenuTitle } from "../Menu";
import { ProjectList } from "../ProjectsMenu";
import { Button, LinkButton } from "../ui";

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
            ? "Bırak, bağlayalım"
            : pendingHandle
              ? "Video hazır, bir tık kaldı"
              : "Medya dosyasını seç"
        }
        text={
          pendingHandle
            ? "Transkript ve stil geri yüklendi. Tarayıcı, kayıtlı dosyayı yeniden açmak için senin onayını istiyor."
            : current?.media
              ? "Transkript ve stil geri yüklendi. Oynatmak ve altyazılı video oluşturmak için dosyayı yeniden seç; kelime zamanları korunur."
              : "Altyazı yüklendi. Oynatmak ve altyazılı video oluşturmak için video ya da ses dosyasını seç."
        }
        actions={
          pendingHandle ? (
            <>
              <Button variant="primary" size="lg" className={DROP_BTN} onClick={onAllowHandle} title={pendingHandle.name}>
                “{pendingHandle.name}” dosyasını aç
              </Button>
              <Button size="lg" className={DROP_BTN} onClick={onPickFile}>
                Başka dosya seç
              </Button>
            </>
          ) : (
            <Button variant="primary" size="lg" className={DROP_BTN} onClick={onPickFile} title={current?.media?.name}>
              {current?.media ? `“${current.media.name}” dosyasını seç` : "Dosyayı seç"}
            </Button>
          )
        }
        fine="Dosyayı pencereye de sürükleyebilirsin."
      />
    );
  }

  return (
    <Dropzone
      title={dragging ? "Bırak, başlayalım" : "Video ya da ses dosyası aç"}
      text="Konuşmayı yazıya döker, çevirir, seslendirir ve altyazıyı videonun içine yazar. Türkçe ve İngilizce desteklenir. Her şey bu bilgisayarda, ekran kartında çalışır; dosyan hiçbir yere gönderilmez."
      actions={
        <>
          <Button variant="primary" size="lg" className={DROP_BTN} onClick={onPickFile}>
            Dosya aç
          </Button>
          {liveWaiting ? (
            <Button size="lg" className={DROP_BTN} onClick={onStopLive} title="Kayıt beklemesini iptal et">
              Model hazırlanıyor, iptal et
            </Button>
          ) : (
            <Button
              size="lg"
              className={DROP_BTN}
              onClick={onGoLive}
              disabled={!!micBlocked}
              title={micBlocked ?? undefined}
            >
              <IconMic /> Mikrofonla başla
            </Button>
          )}
          <Button size="lg" className={DROP_BTN} onClick={onOpenTextDub}>
            <IconSound /> Metin seslendir
          </Button>
        </>
      }
      fine={
        <>
          Dosyayı pencereye sürükleyebilirsin: MP4, MOV, MKV, WebM, MP3, M4A, WAV, FLAC, OGG; altyazı için SRT ve VTT.{" "}
          {cachedModels.has(model) ? (
            <>{chosen.name} modeli bu tarayıcıda hazır; internet olmadan da çalışır.</>
          ) : offline ? (
            <>
              Çevrimdışısın ve {chosen.name} modeli henüz indirilmemiş. Modeller bir kez indirildikten sonra internet
              olmadan çalışır.
            </>
          ) : (
            <>
              İlk kullanımda yaklaşık {chosen.size} model ({chosen.name}) indirilir ve saklanır.
              {engine.phase === "idle" && (
                <>
                  {" "}
                  <LinkButton onClick={onPrepare}>Şimdi indir</LinkButton>
                </>
              )}
            </>
          )}{" "}
          Claude Code ya da Codex'ten kullanmak istersen{" "}
          <a
            className="text-wave-played underline underline-offset-[0.18em]"
            href="https://harfiyen.dev/mcp/"
            target="_blank"
            rel="noopener noreferrer"
          >
            MCP sunucusu
          </a>{" "}
          da var.
        </>
      }
    >
      {!job && saved.length > 0 && (
        <div className="mt-2.5 grid w-full gap-0.5 border-t border-line pt-3 text-left">
          <MenuTitle>Son projeler</MenuTitle>
          <ProjectList projects={saved} onOpen={onOpenProject} onDelete={onDeleteProject} limit={3} />
        </div>
      )}
    </Dropzone>
  );
}
