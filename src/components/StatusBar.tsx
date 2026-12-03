import { clock, duration as fmtDuration, megabytes, remaining } from "../lib/format";
import type { BurnState } from "../lib/useBurner";
import { isContinued, type EngineState, type Job, type PunctState, type VocalsState } from "../lib/useTranscriber";
import { Meter, RecDot } from "./Indicators";

const ITEM =
  "inline-flex min-w-0 items-center gap-[7px] overflow-hidden text-ellipsis tabular-nums [font-feature-settings:'tnum'_1]";
const ERROR = `${ITEM} text-mercan`;
const DIM = "text-fg-3";

function EngineItem({ engine, modelCached }: { engine: EngineState; modelCached?: boolean }) {
  switch (engine.phase) {
    case "idle":
      return <span className={ITEM}>{modelCached ? "Model önbellekte hazır" : "Model ilk dosyada indirilecek"}</span>;
    case "downloading": {
      const pct = engine.total ? engine.loaded / engine.total : 0;
      return (
        <span className={ITEM} role="status">
          {engine.fromCache ? "Model önbellekten açılıyor" : `Model indiriliyor ${megabytes(engine.loaded)} / ${megabytes(engine.total)} MB`}
          <Meter value={pct} />
        </span>
      );
    }
    case "compiling":
      return <span className={ITEM}>Model hazırlanıyor</span>;
    case "ready":
      return (
        <span className={ITEM} title={engine.gpu ?? engine.fallbackReason ?? undefined}>
          <span
            className={`size-[7px] flex-none rounded-full ${
              engine.provider === "webgpu"
                ? "bg-cini shadow-[0_0_6px_rgba(71,109,230,0.6)]"
                : "bg-firuze shadow-[0_0_6px_rgba(54,194,180,0.6)]"
            }`}
            aria-hidden
          />
          {engine.provider === "webgpu" ? "WebGPU" : "İşlemci (WASM)"}
          {engine.gpu && <span className={DIM}>{engine.gpu}</span>}
          {engine.provider === "wasm" && engine.fallbackReason && <span className={DIM}>{engine.fallbackReason}</span>}
        </span>
      );
    case "error":
      return (
        <span className={ERROR} role="alert">
          Model yüklenemedi: {engine.message}
        </span>
      );
  }
}

function JobItem({ job, engine, liveWaiting }: { job: Job | null; engine: EngineState; liveWaiting: boolean }) {
  // The model progress is on the right; the job itself has not started yet.
  if (liveWaiting) return <span className={ITEM} role="status">Model hazır olunca kayıt başlayacak</span>;
  if (!job) return null;
  if (job.status === "running" && !job.live && engine.phase !== "ready" && engine.phase !== "error") {
    return <span className={ITEM} role="status">Model hazır olunca yazıya dökme başlayacak</span>;
  }
  if (job.live && job.status === "running") {
    return (
      <span className={ITEM} role="status">
        {job.recording ? (
          <>
            <RecDot /> Dinleniyor, {clock(job.decoded)} yazıya döküldü
          </>
        ) : (
          "Son kelimeler yazılıyor"
        )}
      </span>
    );
  }
  switch (job.status) {
    case "idle":
      return <span className={ITEM}>Yazıya dökülmeyi bekliyor</span>;
    case "running": {
      // Of the range being transcribed, or of the whole file.
      const from = job.range?.start ?? 0;
      const to = job.range?.end ?? job.duration;
      const pct = to ? Math.min(99, Math.max(0, Math.floor(((job.decoded - from) / (to - from)) * 100))) : 0;
      return (
        <span className={ITEM} role="status">
          Yazıya dökülüyor %{pct}
          <Meter value={pct / 100} />
          {job.options.vocals && <span className={DIM}>vokal ayrılarak</span>}
          {job.speed > 0.5 && <span className={DIM}>{job.speed.toFixed(1)}× hız</span>}
        </span>
      );
    }
    case "done":
      return (
        <span className={ITEM}>
          {job.words.length} kelime
          <span className={DIM}>
            {job.imported === "tts"
              ? `yapay ses, ${fmtDuration(job.duration ?? job.decoded)}, ${fmtDuration(job.elapsed ?? 0)} içinde`
              : job.imported
                ? `${job.imported} altyazısından`
                : `${fmtDuration(job.range ? job.range.end - job.range.start : (job.duration ?? job.decoded))} ${
                    job.range ? "bölüm" : "kayıt"
                  }, ${fmtDuration(job.elapsed ?? 0)} içinde`}
          </span>
        </span>
      );
    case "cancelled":
      return <span className={ITEM}>Durduruldu, {clock(job.decoded)} konumuna kadar yazıya döküldü</span>;
    case "error":
      return (
        <span className={ERROR} role="alert">
          {job.error}
        </span>
      );
  }
}

function PunctItem({ punct }: { punct: PunctState }) {
  if (punct.phase === "idle") return null;
  if (punct.phase === "error") {
    return (
      <span className={ERROR} role="alert">
        Noktalama eklenemedi: {punct.message}
      </span>
    );
  }
  const pct = punct.total ? punct.done / punct.total : 0;
  return (
    <span className={ITEM} role="status">
      {punct.phase === "download"
        ? `Noktalama modeli indiriliyor ${megabytes(punct.done)} / ${megabytes(punct.total)} MB`
        : "Noktalama ekleniyor"}
      <Meter value={pct} />
    </span>
  );
}

function VocalsItem({ vocals }: { vocals: VocalsState }) {
  if (vocals.phase !== "download") return null;
  return (
    <span className={ITEM} role="status">
      {vocals.fromCache
        ? "Vokal ayırma modeli önbellekten açılıyor"
        : `Vokal ayırma modeli indiriliyor ${megabytes(vocals.loaded)} / ${megabytes(vocals.total)} MB`}
      <Meter value={vocals.total ? vocals.loaded / vocals.total : 0} />
    </span>
  );
}

function BurnItem({ burn }: { burn: BurnState }) {
  if (burn.status !== "running") return null;
  return (
    <span className={ITEM} role="status">
      Video oluşturuluyor %{Math.floor(burn.progress * 100)}
      {burn.remaining !== null && `, ${remaining(burn.remaining)} kaldı`}
      <Meter value={burn.progress} />
    </span>
  );
}

const ACTION =
  "cursor-pointer rounded-ui-sm border border-line bg-transparent px-1.5 py-px text-[11px] leading-[15px] text-fg-2 hover:bg-line hover:text-fg";

export function StatusBar({
  engine,
  modelCached,
  job,
  burn,
  notice,
  punct,
  vocals,
  liveWaiting,
  onStop,
  onDiscard,
  onResume,
}: {
  engine: EngineState;
  modelCached?: boolean;
  job: Job | null;
  liveWaiting: boolean;
  burn: BurnState;
  punct: PunctState;
  vocals: VocalsState;
  /** One-off problem to show, e.g. microphone permission denied. */
  notice: string | null;
  /** Stop the transcription and keep what is written. */
  onStop: () => void;
  /** Stop it and drop the job: nothing is saved. */
  onDiscard: () => void;
  /** Go on with a stopped transcription; missing when it cannot. */
  onResume?: () => void;
}) {
  const transcribing = job?.status === "running" && !job.live;
  return (
    <footer className="flex items-center gap-[18px] border-t border-line-soft bg-well px-3.5 text-[11px] tracking-[-0.005em] whitespace-nowrap text-fg-2 max-[860px]:order-5 max-[860px]:mt-auto max-[860px]:h-[26px]">
      {notice && (
        <span className={ERROR} role="alert">
          {notice}
        </span>
      )}
      <JobItem job={job} engine={engine} liveWaiting={liveWaiting} />
      {transcribing && (
        <span className="inline-flex flex-none gap-1.5">
          <button type="button" className={ACTION} title="Şimdiye kadar dökülen kısım proje olarak kalır" onClick={onStop}>
            Durdur
          </button>
          {/* A continued job is already saved as a project: only stopping makes sense. */}
          {!isContinued(job) && (
            <button type="button" className={ACTION} title="Yanlış dosya mı? Döküm silinir, proje kaydedilmez" onClick={onDiscard}>
              İptal
            </button>
          )}
        </span>
      )}
      {onResume && (
        <button type="button" className={`${ACTION} flex-none`} title="Kaldığı yerden yazıya dökmeye devam et" onClick={onResume}>
          Devam et
        </button>
      )}
      <VocalsItem vocals={vocals} />
      <PunctItem punct={punct} />
      <BurnItem burn={burn} />
      <span className="flex-1" />
      <EngineItem engine={engine} modelCached={modelCached} />
    </footer>
  );
}
