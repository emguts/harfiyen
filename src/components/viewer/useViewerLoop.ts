import { useEffect, useRef, type RefObject } from "react";
import type { CaptionRenderer } from "../../captions/renderer";
import type { CaptionSettings } from "../../captions/style";
import type { Placement } from "../../lib/crop";
import {
  historyAt,
  levelsAt,
  LiveHistory,
  paletteById,
  RelativeLevels,
  usesHistory,
  type AuraFrame,
  type AuraLevels,
} from "../../render/aura";
import type { Compositor, PhotoFrame } from "../../render/compositor";
import type { KineticRenderer } from "../../render/kinetic/renderer";
import type { LogoLayer } from "../../render/logoLayer";
import type { PhotoLayout } from "../../render/photoLayout";

export interface ViewerLoopParams {
  stage: RefObject<HTMLDivElement | null>;
  compositor: Compositor | null;
  el: HTMLMediaElement | null;
  isVideo: boolean;
  frame: { w: number; h: number };
  stageSize: { w: number; h: number };
  live: boolean;
  liveTime: number | null;
  liveLevels?: RefObject<AuraLevels | null>;
  bands: Float32Array;
  auraId: CaptionSettings["aura"];
  auraStyle: NonNullable<CaptionSettings["auraStyle"]>;
  placement: Placement | null;
  /** A crop following the faces: where it is at a moment; null keeps `placement`. */
  placeAt?: ((t: number) => Placement) | null;
  shownLogo: LogoLayer | null;
  blurred: boolean;
  ground: "video" | "blur" | null;
  photoPic: "video" | "blur" | null;
  photo: ImageBitmap | null;
  bgVideo: HTMLVideoElement | null;
  photoVideo: string | null;
  layoutKey: string;
  captions: CaptionRenderer | null;
  kinetic: KineticRenderer | null;
  subscribeTime?: (cb: () => void) => () => void;
}

/**
 * Demand-driven render loop for the Viewer canvas + muted background video sync.
 * Runs rAF continuously only while playing or recording live; when paused it draws
 * once on seek, media decode, resize, or prop/caption/aura updates.
 */
export function useViewerLoop({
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
  auraId,
  auraStyle,
  placement,
  placeAt = null,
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
  subscribeTime,
}: ViewerLoopParams) {
  // Refs read inside the draw function so word/settings updates never restart the
  // loop (restarting would reset the aura's wall clock or flash during seeks).
  const liveRef = useRef(0);
  liveRef.current = liveTime ?? 0;
  const bandsRef = useRef(bands);
  bandsRef.current = bands;
  const paletteRef = useRef(paletteById(auraId).colors);
  paletteRef.current = paletteById(auraId).colors;
  const auraStyleRef = useRef(auraStyle);
  auraStyleRef.current = auraStyle;
  const captionsRef = useRef(captions);
  captionsRef.current = captions;
  const kineticRef = useRef(kinetic);
  kineticRef.current = kinetic;

  const auraClock = useRef(performance.now());
  const smooth = useRef<AuraLevels>({ low: 0, mid: 0, high: 0 });
  const slowEnergy = useRef(0);
  const relativeLive = useRef(new RelativeLevels());
  const lastLive = useRef(performance.now());
  const liveHistory = useRef(new LiveHistory());
  const requestDrawRef = useRef<() => void>(() => {});

  // Keep the looping muted background video in sync with the main media clock.
  useEffect(() => {
    if (!bgVideo || !photoPic) return;
    bgVideo.muted = true;
    bgVideo.loop = true;
    if (live) {
      const startLive = () => void bgVideo.play().catch(() => {});
      startLive();
      bgVideo.addEventListener("loadedmetadata", startLive);
      return () => {
        bgVideo.removeEventListener("loadedmetadata", startLive);
        bgVideo.pause();
      };
    }
    if (!el) return;
    const syncTime = () => {
      const d = bgVideo.duration;
      if (Number.isFinite(d) && d > 0 && !bgVideo.seeking) {
        const target = el.currentTime % d;
        if (Math.abs(bgVideo.currentTime - target) > 0.08) bgVideo.currentTime = target;
      }
    };
    const onPlay = () => {
      syncTime();
      void bgVideo.play().catch(() => {});
    };
    const onPause = () => bgVideo.pause();
    const onSeeked = () => {
      if (el.paused) syncTime();
    };
    const onLoaded = () => {
      syncTime();
      if (!el.paused) void bgVideo.play().catch(() => {});
    };
    if (!el.paused) onPlay();
    else syncTime();
    bgVideo.addEventListener("loadedmetadata", onLoaded);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onPause);
    el.addEventListener("seeked", onSeeked);
    return () => {
      bgVideo.removeEventListener("loadedmetadata", onLoaded);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onPause);
      el.removeEventListener("seeked", onSeeked);
      bgVideo.pause();
    };
  }, [bgVideo, el, live, photoPic, photoVideo]);

  // Demand-driven render loop: redraw only when the picture, caption, or size changed.
  useEffect(() => {
    const st = stage.current;
    if (!compositor || !st || (!el && !live)) return;
    let activeLoop = true;
    let raf = 0;
    let last = "";
    /** Cap animated preview rendering at ~60 fps so 120/144/240 Hz monitors don't multiply GPU/Canvas2D work. */
    let lastAnimDraw = 0;
    let lastPlace: Placement | null | undefined = undefined;
    let anchorMedia = -1;
    let anchorWall = 0;
    let smoothT = 0;
    /** A video frame has been drawn: from then on a seek keeps it up until the new one is decoded. */
    let drawn = false;
    const cropKey = `${placement ? JSON.stringify(placement) : ""}|${shownLogo ? `${shownLogo.corner}${shownLogo.size}${shownLogo.opacity}` : ""}`;
    const layout = JSON.parse(layoutKey) as PhotoLayout | null;
    const photoFrame: PhotoFrame | null = photoPic && photo ? { kind: "photo", image: photo, video: bgVideo, layout } : null;

    const shouldAnimate = () => !document.hidden && (live || (!!el && !el.paused && !el.ended));

    const draw = () => {
      raf = 0;
      if (!activeLoop) return;
      if (document.hidden) return;
      const animating = shouldAnimate();
      const nowWall = performance.now();
      if (animating && nowWall - lastAnimDraw < 15.5) {
        raf = requestAnimationFrame(draw);
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const isFullscreen = document.fullscreenElement === st;
      // Keep preview light even on 1440p/4K HiDPI displays or integrated GPUs:
      // pure Aura shaders (e.g. raymarched Küre / Halo) cap at 540p short side in windowed preview,
      // video/photo caps at 720p windowed (1080p fullscreen). Export always renders at full output size.
      const maxShort = isFullscreen ? 1080 : ground ? 720 : 540;
      const frameShort = Math.max(1, Math.min(frame.w, frame.h));
      const capFit = Math.min(1, maxShort / frameShort);
      const fit = Math.min(capFit, (st.clientWidth * dpr) / frame.w, (st.clientHeight * dpr) / frame.h);
      const w = Math.max(2, Math.round(frame.w * fit));
      const h = Math.max(2, Math.round(frame.h * fit));
      let t = liveRef.current;
      if (el && !live) {
        const rawT = el.currentTime;
        const now = performance.now();
        if (el.paused || el.ended || el.seeking || el.readyState < 2 || Math.abs(rawT - smoothT) > 0.08) {
          anchorMedia = rawT;
          anchorWall = now;
          smoothT = rawT;
        } else {
          if (rawT !== anchorMedia) {
            anchorMedia = rawT;
            anchorWall = now;
          }
          const extrapolated = anchorMedia + ((now - anchorWall) / 1000) * el.playbackRate;
          smoothT = Math.max(smoothT, Math.min(anchorMedia + 0.04, extrapolated));
        }
        t = smoothT;
      }
      // No picture (or a video used for its sound) and no photo: the aura. It follows the media clock (so
      // the export matches); while recording it drifts with the wall clock instead.
      let aura: AuraFrame | null = null;
      if (!ground) {
        let levels = levelsAt(bandsRef.current, t);
        const raw = live ? liveLevels?.current : null;
        if (raw) {
          // Mic levels arrive every ~100 ms; ease towards them every frame.
          const sm = smooth.current;
          for (const k of ["low", "mid", "high"] as const) {
            sm[k] += (raw[k] - sm[k]) * (raw[k] > sm[k] ? 0.35 : 0.08);
          }
          // Punch: how far the voice is above its own slow average.
          const e = (sm.low + sm.mid + sm.high) / 3;
          slowEnergy.current += (e - slowEnergy.current) * 0.04;
          const now = performance.now();
          const dt = Math.min(0.1, (now - lastLive.current) / 1000);
          lastLive.current = now;
          const punch = Math.min(1, Math.max(0, (e - slowEnergy.current - 0.04) * 4));
          levels = relativeLive.current.apply({ ...sm, punch }, dt);
        }
        const time = live ? (performance.now() - auraClock.current) / 1000 : t;
        // Ufuk and Sırtlar draw the last seconds: from the bands, or from what the microphone gave so far.
        let history: Float32Array | undefined;
        if (live) liveHistory.current.push(time, levels);
        if (usesHistory(auraStyleRef.current)) {
          const b = bandsRef.current;
          history = historyAt(live ? liveHistory.current.at : (at) => levelsAt(b, at), time);
        }
        aura = { kind: "aura", time, levels, palette: paletteRef.current, style: auraStyleRef.current, history };
      }
      const cap = kineticRef.current
        ? kineticRef.current.frame(t, aura?.levels ?? levelsAt(bandsRef.current, t))
        : (captionsRef.current?.frame(t) ?? null);
      const bgKey = bgVideo && photoFrame ? `${bgVideo.currentTime}|${bgVideo.readyState}` : "";
      // A following crop is where it is at this moment.
      const place = placeAt && !aura && !photoFrame ? placeAt(t) : placement;
      const key = aura
        ? `${w}x${h}|${aura.time}|${aura.palette}|${aura.style}|${bandsRef.current.length}|${cap ? `${cap.key}|${cap.scale}` : ""}`
        : `${w}x${h}|${t}|${el?.readyState}|${bgKey}|${cropKey}|${place === placement ? "" : `${place!.src.x},${place!.src.y}`}|${cap ? `${cap.key}|${cap.scale}` : ""}`;
      const video = !aura && !photoFrame && isVideo && el ? (el as HTMLVideoElement) : null;
      const activeVideo = video ?? (photoFrame ? bgVideo : null);
      // While scrubbing, the element has no frame (readyState < 2) until the
      // seek lands; drawing then would flash black, so the last frame stays.
      const waiting = !!activeVideo && drawn && activeVideo.readyState < 2;
      if (key !== last && !waiting) {
        last = key;
        if (animating) lastAnimDraw = nowWall;
        compositor.resize(w, h);
        // Only upload placement uniforms when the placement actually changed.
        if (place !== lastPlace) {
          lastPlace = place;
          compositor.setPlacement(place);
        }
        compositor.render(aura ?? photoFrame ?? video, cap);
        if (activeVideo && activeVideo.readyState >= 2) drawn = true;
      }
      if (animating) {
        raf = requestAnimationFrame(draw);
      }
    };

    const scheduleDraw = () => {
      if (!activeLoop || raf || document.hidden) return;
      raf = requestAnimationFrame(draw);
    };
    const onVisibility = () => {
      if (!document.hidden) scheduleDraw();
    };

    requestDrawRef.current = scheduleDraw;

    const elEvents = [
      "play",
      "playing",
      "pause",
      "ended",
      "seeking",
      "seeked",
      "timeupdate",
      "loadeddata",
      "canplay",
      "loadedmetadata",
      "ratechange",
    ] as const;
    if (el) {
      for (const ev of elEvents) el.addEventListener(ev, scheduleDraw);
    }
    const bgEvents = ["loadeddata", "canplay", "seeked", "loadedmetadata", "play", "playing"] as const;
    if (bgVideo && photoFrame) {
      for (const ev of bgEvents) bgVideo.addEventListener(ev, scheduleDraw);
    }
    window.addEventListener("resize", scheduleDraw);
    document.addEventListener("visibilitychange", onVisibility);

    scheduleDraw();

    return () => {
      activeLoop = false;
      requestDrawRef.current = () => {};
      cancelAnimationFrame(raf);
      if (el) {
        for (const ev of elEvents) el.removeEventListener(ev, scheduleDraw);
      }
      if (bgVideo && photoFrame) {
        for (const ev of bgEvents) bgVideo.removeEventListener(ev, scheduleDraw);
      }
      window.removeEventListener("resize", scheduleDraw);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    stage,
    compositor,
    el,
    isVideo,
    frame,
    live,
    liveLevels,
    placement,
    placeAt,
    shownLogo,
    blurred,
    ground,
    photoPic,
    photo,
    bgVideo,
    layoutKey,
  ]);

  // Trigger a single redraw when ref-backed render inputs or stage size change while paused.
  useEffect(() => {
    requestDrawRef.current();
  }, [captions, kinetic, bands, auraId, auraStyle, stageSize, liveTime]);

  // Also redraw on external time updates (e.g. paused scrub/preview).
  useEffect(() => {
    if (!subscribeTime) return;
    return subscribeTime(() => requestDrawRef.current());
  }, [subscribeTime]);
}
