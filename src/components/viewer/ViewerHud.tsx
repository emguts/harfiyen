import { useSyncExternalStore } from "react";
import { ASPECTS, type Aspect, type Crop } from "../../lib/crop";
import { clock } from "../../lib/format";
import { IconCollapse, IconCrop, IconExpand, IconPause, IconPlay } from "../icons";
import { RecDot } from "../Indicators";
import { T } from "../../i18n";

const HUD_BTN =
  "grid size-[30px] place-items-center rounded-full border-0 bg-white/14 text-white hover:bg-white/26";

const NOOP_SUBSCRIBE = () => () => {};

/** Isolated 1 Hz clock readout so playback ticks never re-render Viewer or ViewerHud. */
function ViewerHudClock({
  subscribeTime,
  getTime,
  fallbackTime,
  duration,
}: {
  subscribeTime?: (cb: () => void) => () => void;
  getTime?: () => number;
  fallbackTime: number;
  duration: number;
}) {
  const sec = useSyncExternalStore(
    subscribeTime ?? NOOP_SUBSCRIBE,
    () => Math.max(0, Math.floor(getTime ? getTime() : fallbackTime)),
  );
  return (
    <span className="text-[12px] text-white tabular-nums">
      {clock(sec)} / {clock(duration)}
    </span>
  );
}

/** Isolated fullscreen range scrubber so scrubbing/playback updates only the slider. */
function FullscreenScrubber({
  subscribeTime,
  getTime,
  fallbackTime,
  duration,
  onSeek,
}: {
  subscribeTime?: (cb: () => void) => () => void;
  getTime?: () => number;
  fallbackTime: number;
  duration: number;
  onSeek: (t: number) => void;
}) {
  const t = useSyncExternalStore(
    subscribeTime ?? NOOP_SUBSCRIBE,
    () => Math.round((getTime ? getTime() : fallbackTime) * 20) / 20,
  );
  return (
    <input
      className="flex-1 accent-cini"
      type="range"
      min={0}
      max={duration || 1}
      step={0.01}
      value={t}
      onChange={(e) => onSeek(Number(e.target.value))}
      aria-label={T.viewer.position}
    />
  );
}

export function ViewerHud({
  live,
  url,
  hasWords,
  playing,
  duration,
  fallbackTime,
  subscribeTime,
  getTime,
  onToggle,
  onSeek,
  fullscreen,
  onToggleFullscreen,
  hud,
  draft,
  canCrop,
  crop,
  cropLocked,
  hasPicture,
  onStartCrop,
  pickingAspect,
  onPickAspect,
  preparing,
  following,
  notice,
}: {
  live: boolean;
  url: string | null;
  hasWords: boolean;
  playing: boolean;
  duration: number;
  fallbackTime: number;
  subscribeTime?: (cb: () => void) => () => void;
  getTime?: () => number;
  onToggle: () => void;
  onSeek: (t: number) => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  hud: string;
  draft: Crop | null;
  canCrop: boolean;
  crop: Crop | null;
  cropLocked: boolean;
  hasPicture: boolean;
  onStartCrop: () => void;
  pickingAspect: boolean;
  onPickAspect: (a: Aspect) => void;
  preparing: boolean;
  following: boolean;
  notice?: React.ReactNode;
}) {
  return (
    <>
      {live && !hasWords && (
        <p className="absolute m-0 inline-flex items-center gap-2 text-fg-2">
          <RecDot /> {T.viewer.listening}
        </p>
      )}
      {live && canCrop && (
        <div
          className={`absolute inset-x-0 bottom-0 flex items-center justify-end gap-2.5 bg-linear-to-b from-transparent to-black/60 transition-opacity duration-200 ease-[ease] ${hud}`}
        >
          <button
            className={`${HUD_BTN} relative disabled:opacity-40`}
            onClick={onStartCrop}
            disabled={cropLocked}
            aria-label={T.viewer.aspect}
            title={T.viewer.aspectTip}
          >
            <IconCrop />
            {crop && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-cini" aria-hidden />}
          </button>
        </div>
      )}
      {!live && url && !draft && (
        <div
          className={`absolute inset-x-0 bottom-0 flex items-center gap-2.5 bg-linear-to-b from-transparent to-black/60 transition-opacity duration-200 ease-[ease] motion-reduce:transition-none ${hud}`}
        >
          <button className={HUD_BTN} onClick={onToggle} aria-label={playing ? T.viewer.pause : T.viewer.play}>
            {playing ? <IconPause /> : <IconPlay />}
          </button>
          <ViewerHudClock
            subscribeTime={subscribeTime}
            getTime={getTime}
            fallbackTime={fallbackTime}
            duration={duration}
          />
          {fullscreen && (
            <FullscreenScrubber
              subscribeTime={subscribeTime}
              getTime={getTime}
              fallbackTime={fallbackTime}
              duration={duration}
              onSeek={onSeek}
            />
          )}
          {canCrop && (
            <button
              className={`${HUD_BTN} relative ml-auto disabled:opacity-40`}
              onClick={onStartCrop}
              disabled={cropLocked}
              aria-label={hasPicture ? T.viewer.crop : T.viewer.aspect}
              title={
                cropLocked
                  ? T.viewer.cropLocked
                  : hasPicture
                    ? T.viewer.cropTip
                    : T.viewer.aspectTip
              }
            >
              <IconCrop />
              {/* The video or audio stage is framed. */}
              {crop && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-cini" aria-hidden />}
            </button>
          )}
          <button
            className={`${HUD_BTN} ${canCrop ? "" : "ml-auto"}`}
            onClick={onToggleFullscreen}
            aria-label={fullscreen ? T.viewer.exitFullscreen : T.viewer.fullscreen}
            title={T.viewer.fullscreenTip}
          >
            {fullscreen ? <IconCollapse /> : <IconExpand />}
          </button>
        </div>
      )}
      {!hasPicture && pickingAspect && (url || live) && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center p-2.5"
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full bg-black/75 p-0.5 shadow-[0_2px_10px_rgba(0,0,0,0.4)] backdrop-blur-md"
            role="radiogroup"
            aria-label={T.viewer.aspect}
          >
            {ASPECTS.filter((a) => a.value !== "free").map((a) => {
              const activeAspect = crop?.aspect ?? "16:9";
              const pressed = activeAspect === a.value;
              return (
                <button
                  key={a.value}
                  type="button"
                  role="radio"
                  aria-checked={pressed}
                  aria-pressed={pressed}
                  title={`${T.crop.aspects[a.value]} (${a.value === "16:9" ? "1920×1080" : a.value === "9:16" ? "1080×1920" : a.value === "4:5" ? "1080×1350" : "1080×1080"})`}
                  className="h-7 rounded-full border-0 bg-transparent px-3 text-[12px] font-medium text-white/75 transition-colors duration-150 not-aria-pressed:hover:text-white aria-pressed:bg-white aria-pressed:text-black"
                  onClick={() => onPickAspect(a.value)}
                >
                  {a.value}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {url && preparing && !notice && (
        <p
          className="pointer-events-none absolute top-2.5 right-2.5 m-0 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white/85"
          role="status"
        >
          <span className="size-1.5 animate-pulse rounded-full bg-cini motion-reduce:animate-none" aria-hidden />
          {T.viewer.preparing}
        </p>
      )}
      {url && following && !notice && !pickingAspect && (
        <p
          className="pointer-events-none absolute top-2.5 left-2.5 m-0 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white/85"
          role="status"
        >
          <span className="size-1.5 animate-pulse rounded-full bg-cini motion-reduce:animate-none" aria-hidden />
          {T.viewer.following}
        </p>
      )}
      {url && notice && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-6">
          <p className="m-0 max-w-[400px] rounded-ui border border-line bg-pane/95 px-4 py-3 text-center text-[13px] leading-[1.55] text-fg-2 shadow-[0_8px_24px_rgba(0,0,0,0.4)]">
            {notice}
          </p>
        </div>
      )}
    </>
  );
}
