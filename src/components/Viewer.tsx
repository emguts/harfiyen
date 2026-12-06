import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { loadCaptionFont } from "../captions/fonts";
import { CaptionRenderer } from "../captions/renderer";
import { photoLayoutOf, shownPhoto, shownPicture, type CaptionSettings } from "../captions/style";
import type { Word } from "../engine";
import { cropFor, framing, wholeCrop, type Aspect, type Crop } from "../lib/crop";
import type { Player } from "../lib/usePlayer";
import type { AuraLevels } from "../render/aura";
import { createCompositor, type Compositor } from "../render/compositor";
import { backdropFor } from "../render/kinetic/types";
import type { KineticRenderer } from "../render/kinetic/renderer";
import { reportStaleBuild } from "../lib/staleBuild";
import type { LogoLayer } from "../render/logoLayer";
import { CropOverlay } from "./CropOverlay";
import { useViewerKeys } from "./viewer/useViewerKeys";
import { useViewerLoop } from "./viewer/useViewerLoop";
import { ViewerHud } from "./viewer/ViewerHud";
import { FaceOverlay } from "./FaceOverlay";
import type { Faces } from "../faces";
import { facesOnFrame } from "../faces/avoid";
import { placementAt, type Follow } from "../faces/reframe";
import { T } from "../i18n";

/** The media element only decodes; the picture is drawn on the canvas. */
const MEDIA = "pointer-events-none absolute size-px opacity-0";

/** Audio files get a 16:9 black frame so captions can still be previewed. */
const AUDIO_FRAME = { w: 1920, h: 1080 };

type Destroyable = { destroy?: () => void };

type KineticModule = typeof import("../render/kinetic/renderer");
/** The kinetic stage's code (with all its scenes), fetched the first time a project turns it on. */
let kineticModule: KineticModule | null = null;
let kineticLoad: Promise<KineticModule> | null = null;
function loadKinetic(): Promise<KineticModule> {
  kineticLoad ??= import("../render/kinetic/renderer").then(
    (m) => (kineticModule = m),
    (e: unknown) => {
      // A deploy since this tab opened, or offline: the update toast offers the reload; a later try fetches again.
      kineticLoad = null;
      reportStaleBuild();
      throw e;
    },
  );
  return kineticLoad;
}

/**
 * The player. The media element only decodes and plays sound; the picture
 * and the caption are drawn by the same compositor that burns captions into
 * the exported video (WebGPU, with a 2D fallback). Going fullscreen enlarges
 * this whole stage, so captions stay visible.
 */
export function Viewer({
  player,
  words,
  settings,
  liveTime = null,
  liveLevels,
  bands,
  loudness,
  speakers,
  children,
  notice,
  lang,
  following = false,
  crop = null,
  onCrop,
  cropLocked = false,
  logo = null,
  photo = null,
  photoVideo = null,
  size = null,
  subscribeTime,
  getTime,
  faces = null,
  captionFaces = null,
  follow = null,
  status = null,
}: {
  /** Raw microphone levels while recording (updated in place). */
  liveLevels?: React.RefObject<AuraLevels | null>;
  /** Aura band levels, for audio-only projects. */
  bands: Float32Array;
  /** Speech loudness, for "Sesle vurgula". */
  loudness: Float32Array;
  /** The speakers' names to show over the captions; null not to. */
  speakers: string[] | null;
  player: Player;
  words: Word[];
  settings: CaptionSettings;
  /** Live microphone: show the caption at this time, with no media element. */
  liveTime?: number | null;
  /** Shown instead of the picture when no file is open. */
  children?: React.ReactNode;
  /** Shown over the picture when it cannot be shown (a codec this browser cannot decode). */
  notice?: React.ReactNode;
  /** Language of the words; decides how they are uppercased. */
  lang: string;
  /** The preview follows a running transcription (see useFollow). */
  following?: boolean;
  /** How the video picture is framed; ignored for audio. */
  crop?: Crop | null;
  /** Frame the video from the player (the crop button); missing hides it. */
  onCrop?: (c: Crop | null) => void;
  /** An export is running: the framing cannot change. */
  cropLocked?: boolean;
  /** The user's logo in its corner; null for none. */
  logo?: LogoLayer | null;
  /** The user's photo, drawn in place of the aura when the settings pick it; null when there is none. */
  photo?: ImageBitmap | null;
  /** Object URL of the user's background video, when the background media is a video. */
  photoVideo?: string | null;
  /** The size the video is written at, when known; the preview draws at it. */
  size?: { w: number; h: number } | null;
  /** Optional external playback-time subscription (falls back to player.time when omitted). */
  subscribeTime?: (cb: () => void) => () => void;
  /** Optional external playback-time reader (falls back to player.time when omitted). */
  getTime?: () => number;
  /** Faces to mark with boxes over the picture (only on the screen); null for none. */
  faces?: Faces | null;
  /** Faces to keep the captions off, once found; null for none. */
  captionFaces?: Faces | null;
  /** The crop moving to whoever speaks (faces/reframe.ts); null keeps it where it is. */
  follow?: Follow | null;
  /** Work going on for the picture (finding the faces), shown over it; null for none. */
  status?: string | null;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const [compositor, setCompositor] = useState<Compositor | null>(null);
  const [bgVideo, setBgVideo] = useState<HTMLVideoElement | null>(null);
  /** The video's own size; the frame drawn is the cropped part of it. */
  const [picture, setPicture] = useState(AUDIO_FRAME);
  const [fontTick, setFontTick] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [idle, setIdle] = useState(false);
  /** The framing being edited on the player; null when not cropping. */
  const [draft, setDraft] = useState<Crop | null>(null);
  /** Aspect picker pill shown on the player for audio-only / mic / TTS projects. */
  const [pickingAspect, setPickingAspect] = useState(false);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });

  const { el, isVideo, url } = player;
  const live = !url && liveTime !== null;
  const active = !!url || live;

  const playerTimeExt = player as Player & {
    subscribeTime?: (cb: () => void) => () => void;
    getTime?: () => number;
  };
  const effSubscribeTime = subscribeTime ?? playerTimeExt.subscribeTime;
  const effGetTime = getTime ?? playerTimeExt.getTime;

  // One compositor per mounted <canvas>; kept stable across url / live changes.
  useEffect(() => {
    if (!canvasEl) return;
    let c: Compositor | null = null;
    let mounted = true;
    createCompositor(canvasEl)
      .then((x) => {
        if (mounted) setCompositor((c = x));
        else x.destroy();
      })
      .catch((e) => {
        if (mounted) console.error("createCompositor failed:", e);
      });
    return () => {
      mounted = false;
      c?.destroy();
      setCompositor(null);
    };
  }, [canvasEl]);

  const activeFont = settings.kinetic?.on ? settings.kinetic.font : settings.font;
  const activeItalic = !settings.kinetic?.on && !!settings.italic;
  useEffect(() => {
    let mounted = true;
    loadCaptionFont(activeFont, document.fonts, activeItalic)
      .then(() => mounted && setFontTick((n) => n + 1))
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [activeFont, activeItalic]);

  useEffect(() => {
    if (!el || !isVideo) {
      setPicture(AUDIO_FRAME);
      return;
    }
    const v = el as HTMLVideoElement;
    const update = () => v.videoWidth && setPicture({ w: v.videoWidth, h: v.videoHeight });
    update();
    v.addEventListener("loadedmetadata", update);
    return () => v.removeEventListener("loadedmetadata", update);
  }, [el, isVideo]);

  const shownPic = shownPicture(settings, isVideo && !live);
  const photoPic = shownPic ? null : shownPhoto(settings, !!photo);
  const ground = shownPic ?? photoPic;
  const layoutKey = JSON.stringify(photoLayoutOf(settings));
  const ownPicture = isVideo && !live && picture !== AUDIO_FRAME;
  const hasPicture = ownPicture && !!shownPic;
  const canCrop = (hasPicture || !!url || live) && !!onCrop;
  const shown = hasPicture ? (draft ?? crop) : crop;
  const placing = hasPicture && !!draft && (draft.fit === "fill" || draft.aspect === "free");
  const framed = useMemo(
    () => (shown && !placing ? framing(shown, picture.w, picture.h) : null),
    [shown, placing, picture],
  );
  const view = framed && !framed.none ? framed : null;
  const placement = hasPicture ? (view?.placement ?? null) : null;
  // A crop that follows the faces moves over time; not while it is being edited.
  const moving = placement && follow && !draft ? follow : null;
  const placeAt = useMemo(() => (moving ? (t: number) => placementAt(moving, t) : null), [moving]);
  // Captions and audio stages are laid out on the frame, as in the export: at the size it is written at,
  // so a small video made at 1080p shows its captions as sharp as they come out. Not while cropping
  // (the size follows the crop once it is kept), nor while that size is still of the last frame's shape.
  const ownW = view ? view.size.width : picture.w;
  const ownH = view ? view.size.height : picture.h;
  const sized = ownPicture && !draft && size && Math.abs(size.w / size.h - ownW / ownH) < 0.01 ? size : null;
  const frame = useMemo(() => ({ w: sized ? sized.w : ownW, h: sized ? sized.h : ownH }), [sized, ownW, ownH]);

  useEffect(() => compositor?.setPlacement(placement), [compositor, placement]);
  const shownLogo = draft ? null : logo;
  useEffect(() => compositor?.setLogo(shownLogo), [compositor, shownLogo]);
  const blurred = ground === "blur";
  useEffect(() => compositor?.setBlur(blurred), [compositor, blurred]);

  // Track stage size for crop overlay positioning and demand-driven redraws.
  useEffect(() => {
    const st = stage.current;
    if (!st) return;
    const ro = new ResizeObserver(() => setStageSize({ w: st.clientWidth, h: st.clientHeight }));
    ro.observe(st);
    return () => ro.disconnect();
  }, []);
  const fitScale = Math.min(stageSize.w / frame.w, stageSize.h / frame.h) || 0;
  const shownRect = {
    width: frame.w * fitScale,
    height: frame.h * fitScale,
    left: (stageSize.w - frame.w * fitScale) / 2,
    top: (stageSize.h - frame.h * fitScale) / 2,
  };

  const startCrop = () => {
    if (!canCrop || cropLocked) return;
    if (!hasPicture) {
      setPickingAspect((v) => !v);
      return;
    }
    setDraft(crop ?? cropFor("9:16", picture.w, picture.h));
  };
  const pickAudioAspect = (aspect: Aspect) => {
    if (aspect === "16:9" || aspect === "free") onCrop?.(null);
    else onCrop?.({ ...wholeCrop(aspect), fit: "fit" });
  };
  const finishCrop = () => {
    if (!draft) return;
    onCrop?.(framing(draft, picture.w, picture.h).none ? null : draft);
    setDraft(null);
  };
  useEffect(() => {
    setDraft(null);
    setPickingAspect(false);
  }, [url, cropLocked]);

  const kineticSettings = useMemo(
    () => settings.kinetic && { ...settings.kinetic, backdrop: backdropFor(settings.kinetic, ground) },
    [settings.kinetic, ground],
  );
  const stageSettings = useDeferredValue(kineticSettings);
  // The stage's code is fetched once it is wanted; until then the frame shows no caption ("preparing").
  const [kineticCode, setKineticCode] = useState<KineticModule | null>(kineticModule);
  const wantKinetic = !!kineticSettings?.on;
  useEffect(() => {
    if (!wantKinetic || kineticCode) return;
    let mounted = true;
    loadKinetic()
      .then((m) => mounted && setKineticCode(m))
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [wantKinetic, kineticCode]);
  const preparing =
    (stageSettings !== kineticSettings &&
      !!kineticSettings?.on &&
      (!stageSettings?.on || stageSettings.style !== kineticSettings.style)) ||
    (wantKinetic && !kineticCode);
  const useKinetic = !!stageSettings?.on;
  // The faces where they fall on the frame, for the captions to keep off; only over the video's own picture.
  const avoid = hasPicture ? captionFaces : null;
  const frameFaces = useMemo(() => (avoid ? facesOnFrame(avoid, placeAt ?? placement) : null), [avoid, placeAt, placement]);
  const captions = useMemo(
    () =>
      words.length && !draft && !useKinetic
        ? new CaptionRenderer(words, settings, frame.w, frame.h, settings.voiceEmphasis ? loudness : null, lang, speakers, frameFaces)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [words, settings, frame, fontTick, settings.voiceEmphasis ? loudness : null, lang, speakers, !draft, useKinetic, frameFaces],
  );
  // Preview kinetic at the player's actual size (capped at 540px short side, quantized to 90px steps)
  // so 1080p/4K videos don't render & upload 8–33 MB OffscreenCanvases 60 times a second in preview.
  // Export (render.worker.ts) always renders at full output resolution.
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const frameShort = Math.min(frame.w, frame.h);
  const previewFit =
    stageSize.w > 0 && stageSize.h > 0
      ? Math.min(1, (stageSize.w * dpr) / frame.w, (stageSize.h * dpr) / frame.h)
      : 0.5;
  const kineticShort = Math.min(
    frameShort,
    Math.max(360, Math.min(540, Math.ceil((frameShort * previewFit) / 90) * 90)),
  );
  const kineticFrame = useMemo(() => {
    const scale = kineticShort / Math.max(1, frameShort);
    return {
      w: Math.max(2, Math.round((frame.w * scale) / 2) * 2),
      h: Math.max(2, Math.round((frame.h * scale) / 2) * 2),
    };
  }, [frame.w, frame.h, frameShort, kineticShort]);
  const kinetic = useMemo<KineticRenderer | null>(
    () =>
      words.length && !draft && useKinetic && stageSettings && kineticCode
        ? new kineticCode.KineticRenderer(words, stageSettings, kineticFrame.w, kineticFrame.h, loudness, lang, speakers, true)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [words, stageSettings, kineticFrame, fontTick, loudness, lang, speakers, !draft, useKinetic, kineticCode],
  );

  // Release renderer GPU/OffscreenCanvas resources on replacement or true unmount (StrictMode-safe).
  const mountedRef = useRef(false);
  const latestCaptions = useRef(captions);
  latestCaptions.current = captions;
  const latestKinetic = useRef(kinetic);
  latestKinetic.current = kinetic;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!captions) return;
    return () => {
      const r = captions;
      queueMicrotask(() => {
        if (!mountedRef.current || latestCaptions.current !== r) (r as Destroyable).destroy?.();
      });
    };
  }, [captions]);
  useEffect(() => {
    if (!kinetic) return;
    return () => {
      const r = kinetic;
      queueMicrotask(() => {
        if (!mountedRef.current || latestKinetic.current !== r) (r as Destroyable).destroy?.();
      });
    };
  }, [kinetic]);

  useViewerLoop({
    stage,
    compositor,
    el,
    isVideo,
    frame,
    stageSize,
    live,
    liveTime,
    liveLevels,
    bands,
    auraId: settings.aura,
    auraStyle: settings.auraStyle ?? "aura",
    placement,
    placeAt,
    shownLogo,
    blurred,
    ground,
    photoPic,
    photo,
    bgVideo,
    photoVideo,
    layoutKey,
    captions,
    kinetic,
    subscribeTime: effSubscribeTime,
  });

  useEffect(() => {
    const on = () => setFullscreen(document.fullscreenElement === stage.current);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage.current?.requestFullscreen();
  };

  useViewerKeys({
    active,
    url,
    player,
    getTime: effGetTime,
    draft,
    placing,
    picture,
    canCrop,
    pickingAspect,
    setDraft,
    finishCrop,
    startCrop,
    closeAspect: () => setPickingAspect(false),
    toggleFullscreen,
  });

  // Hide the fullscreen controls while the pointer rests.
  useEffect(() => {
    if (!fullscreen) return;
    let timer = 0;
    const wake = () => {
      setIdle(false);
      clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 2200);
    };
    wake();
    const st = stage.current;
    if (!st) return;
    st.addEventListener("pointermove", wake);
    return () => {
      clearTimeout(timer);
      st.removeEventListener("pointermove", wake);
    };
  }, [fullscreen]);

  const hidden = fullscreen && idle && player.playing;
  const hud = hidden
    ? "opacity-0"
    : fullscreen
      ? "px-6 pt-10 pb-5 opacity-100"
      : "px-3 pt-6 pb-2.5 opacity-0 group-hover/stage:opacity-100 focus-within:opacity-100";
  const canvasClass = `absolute inset-0 size-full object-contain ${hidden ? "cursor-none" : ""}`;

  return (
    <div
      ref={stage}
      data-theme="dark"
      className={`group/stage relative grid min-h-0 min-w-0 flex-1 place-items-center overflow-hidden bg-black group-data-dragging/shell:outline-2 group-data-dragging/shell:-outline-offset-8 group-data-dragging/shell:outline-cini group-data-dragging/shell:outline-dashed ${
        fullscreen ? "rounded-none" : "rounded-ui"
      } ${hidden ? "cursor-none" : ""}`}
    >
      {active && photoPic && photoVideo && (
        <video ref={setBgVideo} src={photoVideo} className={MEDIA} muted loop playsInline preload="auto" />
      )}
      {!live && url && (
        isVideo ? (
          <video ref={player.ref} src={url} className={MEDIA} playsInline preload="auto" />
        ) : (
          <audio ref={player.ref} src={url} className={MEDIA} preload="auto" />
        )
      )}
      {active ? (
        <canvas
          ref={setCanvasEl}
          className={canvasClass}
          onClick={live ? undefined : player.toggle}
          onDoubleClick={live ? undefined : toggleFullscreen}
          aria-label={live ? T.viewer.liveCaptions : player.playing ? T.viewer.pause : T.viewer.play}
        />
      ) : (
        children
      )}
      {!live && url && faces && hasPicture && (
        <FaceOverlay faces={faces} media={el} placement={placeAt ?? placement} rect={shownRect} />
      )}
      {!live && url && status && !draft && (
        <span className="pointer-events-none absolute top-2.5 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-[12px] text-white tabular-nums backdrop-blur-md">
          {status}
        </span>
      )}
      {!live && url && draft && (
        <CropOverlay
          draft={draft}
          onDraft={setDraft}
          picture={picture}
          rect={shownRect}
          onDone={finishCrop}
          onCancel={() => setDraft(null)}
        />
      )}
      <ViewerHud
        live={live}
        url={url}
        hasWords={words.length > 0}
        playing={player.playing}
        duration={player.duration}
        fallbackTime={player.time}
        subscribeTime={effSubscribeTime}
        getTime={effGetTime}
        onToggle={player.toggle}
        onSeek={player.seek}
        fullscreen={fullscreen}
        onToggleFullscreen={toggleFullscreen}
        hud={hud}
        draft={draft}
        canCrop={canCrop}
        crop={crop}
        cropLocked={cropLocked}
        hasPicture={hasPicture}
        onStartCrop={startCrop}
        pickingAspect={pickingAspect}
        onPickAspect={pickAudioAspect}
        preparing={preparing}
        following={following}
        notice={notice}
      />
    </div>
  );
}
