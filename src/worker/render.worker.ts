/// <reference lib="webworker" />
// Writes captions into a video.
//
// Video files: mediabunny decodes and re-encodes (WebCodecs, hardware H.264
// or HEVC where available, at the bitrate chosen in the export menu), the compositor (WebGPU, else 2D canvas) draws every frame with its caption,
// and the audio track is copied over untouched. A slice that fills the frame (upright, for Reels, say) is cut
// out while decoding; a picture fitted into the frame is scaled down while decoding and placed by the compositor.
//
// Audio files and recordings: the picture is the audio-reactive aura (the
// same one the player shows), rendered at 1080p30; the audio is re-encoded
// to AAC (or Opus) for the MP4.
//
// With a dub, the sound in either case is the synthetic voice over the file's
// own audio, which is turned down to the chosen level (or out).
//
// With a trim only that part is written, its first moment at 0:00. Captions,
// the aura and the dub are looked up at the file's own time (output time plus
// the trim's start).
//
// With a jump cut the frames and sound inside the cuts are dropped and what
// follows is moved up to close the gap; the sound fades over a few
// milliseconds at each cut, so it does not click.
//
// The MP4 is written to disk as it is encoded (sink.ts): into the file the
// user picked, or onto the browser's private disk, so hours of video never
// sit in memory.

import {
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  CanvasSource,
  Conversion,
  getFirstEncodableAudioCodec,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  QUALITY_HIGH,
  VideoSample,
  VideoSampleSink,
} from "mediabunny";
import { openInput } from "../lib/mediaFormats";
import { historyAt, levelsAt, paletteById, usesHistory, type AuraLevels } from "../render/aura";
import { addUserFont, loadCaptionFont, type UserFont } from "../captions/fonts";
import { CaptionRenderer, type CaptionImage } from "../captions/renderer";
import { photoLayoutOf, shownPhoto, shownPicture, type CaptionSettings } from "../captions/style";
import type { Word } from "../engine";
import { bleepPlanes } from "../lib/bleep";
import { isKept, keptLength, keptParts, toFile, toOutput, type Kept } from "../lib/cuts";
import { AUDIO_VIDEO, type Encoder, type OutputCodec } from "../lib/videoOutput";
import type { Placement } from "../lib/crop";
import { createCompositor, type Compositor } from "../render/compositor";
import { backdropFor, DEFAULT_KINETIC, disposeStage3D, KineticRenderer } from "../render/kinetic";
import type { LogoLayer } from "../render/logoLayer";
import { DUB_RATE, dubAt, type DubMix } from "../tts/dub";
import { clearRenders, openSink, type Sink } from "./sink";
import { W } from "../i18n/worker";
import type { Faces } from "../faces";
import { placementAt, type Follow } from "../faces/reframe";

declare const self: DedicatedWorkerGlobalScope;

export interface BurnExtras {
  /** Optional second-language caption track (stacked above primary caption). */
  secondary?: { words: Word[]; lang: string };
  /** Optional centered album cover card drawn over the aura/background. */
  cover?: { image: ImageBitmap; size: number };
  /** When set, render a single PNG/JPEG preview frame at this output second instead of encoding the video. */
  previewAt?: { time: number; mime: "image/png" | "image/jpeg" };
}

export type ToRender =
  | {
      type: "burn";
      jobId: number;
      file: File;
      words: Word[];
      settings: CaptionSettings;
      /** The caption font, when the user added it (the worker has no access to their fonts). */
      userFont: UserFont | null;
      bands: Float32Array;
      /** Speech loudness, for "Sesle vurgula". */
      loudness: Float32Array;
      /** Language of the words; decides how they are uppercased. */
      lang: string;
      /** The speakers' names to show over the captions; null not to. */
      speakers: string[] | null;
      /** The faces on the frame (faces/avoid.ts: facesOnFrame) to keep the captions off; missing or null not to. */
      faces?: Faces | null;
      dub: DubMix | null;
      /** The user's logo, a copy of the player's (transferred). */
      logo: LogoLayer | null;
      /** The user's photo, a copy of the player's (transferred); null when this project does not use it. */
      photo: ImageBitmap | null;
      /** The user's background video file when the background media is a video; null otherwise. */
      photoVideo: Blob | null;
      /** Optional MCP extras: dual-language secondary captions, album cover card, or single-frame preview. */
      extras?: BurnExtras;
      encode: Encode;
      /** The file the user picked to save into; null renders to the private disk (or memory). */
      handle: FileSystemFileHandle | null;
    }
  | { type: "cancel"; jobId: number };

export type FromRender =
  | { type: "progress"; jobId: number; progress: number; fps: number }
  | {
      type: "done";
      jobId: number;
      /** The video to download; null when it was saved into the picked file (`saved`). */
      file: File | null;
      saved: string | null;
      size: number;
      elapsed: number;
    }
  | { type: "cancelled"; jobId: number }
  | { type: "error"; jobId: number; message: string };

/**
 * Video codec, bitrate, encoder and size. No bitrate (the file could not be read
 * beforehand) is mediabunny's high quality; no known encoder lets the browser pick.
 */
export interface Encode {
  codec: OutputCodec;
  bitrate: number | null;
  encoder: Encoder;
  /** Frames per second to write at; null or missing keeps the file's own (AUDIO_VIDEO.fps for auras). */
  fps?: number | null;
  /** Picture size of the output; null keeps the file's own, or the crop's (1080p for auras). */
  size: { width: number; height: number } | null;
  /** Part of the video picture to keep, in displayed pixels; null keeps all of it. Ignored for audio files. */
  crop: { left: number; top: number; width: number; height: number } | null;
  /** The whole picture fitted into a frame of another shape (`size` is the frame); null fills the frame. */
  fit: Placement | null;
  /** The crop moving to whoever speaks (faces/reframe.ts): then `crop` gives only the frame's size. Missing: still. */
  follow?: Follow | null;
  /** The part of the file to write, in seconds; null for all of it. */
  trim: { start: number; end: number } | null;
  /** Stretches taken out of it (jump cut), sorted, in file seconds; null for none. */
  cuts: { start: number; end: number }[] | null;
  /** Stretches of the file's sound replaced by a bleep (censored words), sorted, in file seconds; null for none. */
  bleeps: { start: number; end: number }[] | null;
}

// The browser's own choice when the hardware encoder is not there: the processor's.
const acceleration = (encode: Encode) => (encode.encoder === "hardware" ? "prefer-hardware" : "no-preference");

const quality = (encode: Encode) => (encode.bitrate ? new Quality({ bitrate: encode.bitrate }) : QUALITY_HIGH);

const post = (m: FromRender) => self.postMessage(m);

const running = new Map<number, { cancel(): Promise<void> }>();
const sinks = new Map<number, Sink>();
const cancelled = new Set<number>();
const MAX_CANCELLED = 64;
let jobQueue: Promise<void> = Promise.resolve();

function markCancelled(jobId: number) {
  cancelled.add(jobId);
  if (cancelled.size > MAX_CANCELLED) {
    const oldest = cancelled.values().next().value;
    if (oldest !== undefined) cancelled.delete(oldest);
  }
}

/** Closes the output on disk and reports it. */
async function finish(jobId: number, sink: Sink, handle: FileSystemFileHandle | null, started: number) {
  const file = await sink.finish();
  const size = file?.size ?? (await handle!.getFile()).size;
  post({ type: "done", jobId, file, saved: file ? null : handle!.name, size, elapsed: (performance.now() - started) / 1000 });
}

/**
 * The sample with the dub mixed in, on every channel, and the file's own sound turned down to `dub.original`.
 * `t0` is where the output starts in the file: the sample is at output time, the dub at the file's.
 */
function mixDub(sample: AudioSample, dub: DubMix, t0: number): AudioSample {
  const n = sample.numberOfFrames;
  const channels = sample.numberOfChannels;
  const voice = dubAt(dub.clips, sample.timestamp + t0, n, sample.sampleRate);
  const out = new Float32Array(n * channels);
  for (let c = 0; c < channels; c++) {
    const plane = out.subarray(c * n, (c + 1) * n);
    if (dub.original > 0) sample.copyTo(plane, { planeIndex: c, format: "f32-planar" });
    for (let i = 0; i < n; i++) plane[i] = Math.max(-1, Math.min(1, plane[i] * dub.original + voice[i]));
  }
  return new AudioSample({
    data: out,
    format: "f32-planar",
    numberOfChannels: channels,
    sampleRate: sample.sampleRate,
    timestamp: sample.timestamp,
  });
}

/**
 * The sample with the bleep over the stretches in `ranges` (file time); `t0` is where the sample's clock starts in
 * the file. The sample itself when no range falls in it.
 */
function bleepSample(sample: AudioSample, ranges: { start: number; end: number }[], t0: number): AudioSample {
  const n = sample.numberOfFrames;
  const channels = sample.numberOfChannels;
  const from = sample.timestamp + t0;
  const to = from + n / sample.sampleRate;
  if (!ranges.some((r) => r.end > from && r.start < to)) return sample;
  const out = new Float32Array(n * channels);
  const planes: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    const plane = out.subarray(c * n, (c + 1) * n);
    sample.copyTo(plane, { planeIndex: c, format: "f32-planar" });
    planes.push(plane);
  }
  bleepPlanes(planes, from, sample.sampleRate, ranges);
  return new AudioSample({
    data: out,
    format: "f32-planar",
    numberOfChannels: channels,
    sampleRate: sample.sampleRate,
    timestamp: sample.timestamp,
  });
}

/** How long the sound crossfades across a cut, seconds. */
const CUT_FADE = 0.015;

interface CutClock {
  frames: number;
  /** Faded-out audio frames right after the previous cut's start, mixed into the next kept segment's head. */
  tail?: Float32Array[];
}

/**
 * The kept parts of a sample, one after another from `clock.frames` (output
 * frames written so far), crossfaded at the cuts. `t0` is where the sample's
 * timestamps start in the file. The sample itself is not closed.
 */
function cutAudio(sample: AudioSample, t0: number, kept: Kept[], span: { start: number; end: number }, clock: CutClock): AudioSample[] {
  const rate = sample.sampleRate;
  const n = sample.numberOfFrames;
  const channels = sample.numberOfChannels;
  const from = sample.timestamp + t0;
  const to = from + n / rate;
  const fadeFrames = Math.max(1, Math.round(CUT_FADE * rate));
  const out: AudioSample[] = [];
  for (const k of kept) {
    if (k.end <= from) continue;
    if (k.start >= to) break;
    const a = Math.max(0, Math.round((k.start - from) * rate));
    const b = Math.min(n, Math.round((k.end - from) * rate));
    if (b <= a) continue;
    const len = b - a;
    const data = new Float32Array(len * channels);
    // Fades only where a cut is: the span's own ends are written as they are.
    const fadeIn = k.start > span.start + 1e-3;
    const fadeOut = k.end < span.end - 1e-3;
    const tailLen = fadeOut ? Math.min(fadeFrames, Math.max(0, n - b)) : 0;
    const nextTail: Float32Array[] | undefined = tailLen > 0 ? [] : undefined;

    for (let c = 0; c < channels; c++) {
      const plane = data.subarray(c * len, (c + 1) * len);
      sample.copyTo(plane, { planeIndex: c, format: "f32-planar", frameOffset: a, frameCount: len });
      if (fadeIn || fadeOut) {
        for (let i = 0; i < len; i++) {
          const t = from + (a + i) / rate;
          const gIn = fadeIn ? Math.min(1, Math.max(0, (t - k.start) / CUT_FADE)) : 1;
          // When we have post-cut tail frames to overlap into the next part, only micro-taper the last 3ms here.
          const outWindow = tailLen > 0 ? 0.003 : CUT_FADE;
          const gOut = fadeOut ? Math.min(1, Math.max(0, (k.end - t) / outWindow)) : 1;
          const g = Math.min(gIn, gOut);
          if (g < 1) plane[i] *= Math.sin(g * (Math.PI / 2));
        }
      }
      // Mix in the overlapping tail from the previous cut for a true crossfade.
      const prevTail = fadeIn && a === Math.max(0, Math.round((k.start - from) * rate)) ? clock.tail?.[c] : undefined;
      if (prevTail && Math.abs(from + a / rate - k.start) < 2 / rate) {
        const mixLen = Math.min(len, prevTail.length);
        for (let i = 0; i < mixLen; i++) {
          plane[i] = Math.max(-1, Math.min(1, plane[i] + prevTail[i]));
        }
      }
      if (nextTail && tailLen > 0) {
        const tPlane = new Float32Array(tailLen);
        sample.copyTo(tPlane, { planeIndex: c, format: "f32-planar", frameOffset: b, frameCount: tailLen });
        for (let i = 0; i < tailLen; i++) {
          const g = 1 - (i + 0.5) / tailLen;
          tPlane[i] *= Math.sin(g * (Math.PI / 2));
        }
        nextTail.push(tPlane);
      }
    }
    if (fadeIn && Math.abs(from + a / rate - k.start) < 2 / rate) clock.tail = undefined;
    if (nextTail) clock.tail = nextTail;
    out.push(
      new AudioSample({
        data,
        format: "f32-planar",
        numberOfChannels: channels,
        sampleRate: rate,
        timestamp: clock.frames / rate,
      }),
    );
    clock.frames += len;
  }
  return out;
}

/**
 * What is written over the picture: the kinetic stage when it is on (its font loaded), else the captions.
 * `picture` is the video's picture or the photo as drawn, null for the aura.
 */
async function textLayer(
  words: Word[],
  settings: CaptionSettings,
  width: number,
  height: number,
  loudness: Float32Array,
  lang: string,
  speakers: string[] | null,
  picture: "video" | "blur" | null,
  faces: Faces | null = null,
) {
  const k = settings.kinetic?.on ? { ...settings.kinetic, backdrop: backdropFor(settings.kinetic, picture) } : null;
  if (!k) return { captions: new CaptionRenderer(words, settings, width, height, loudness, lang, speakers, faces), kinetic: null };
  await loadCaptionFont(k.font, self.fonts);
  const kinetic = new KineticRenderer(words, k, width, height, loudness, lang, speakers);
  // Some styles fetch their scene's code first; the first frame written must already have it.
  await kinetic.ready;
  return { captions: null, kinetic };
}

interface OverlayHandle {
  draw: (at: number, levels: AuraLevels) => CaptionImage | null;
  destroy(): void;
}

/**
 * Builds the per-frame overlay function: primary captions/kinetic, plus optional secondary-language
 * captions and/or centered album cover card composited cleanly onto one OffscreenCanvas.
 */
async function overlayLayer(
  words: Word[],
  settings: CaptionSettings,
  width: number,
  height: number,
  loudness: Float32Array,
  lang: string,
  speakers: string[] | null,
  picture: "video" | "blur" | null,
  extras?: BurnExtras,
  faces: Faces | null = null,
): Promise<OverlayHandle> {
  const { captions, kinetic } = await textLayer(words, settings, width, height, loudness, lang, speakers, picture, faces);
  const secondary =
    !kinetic && !settings.hidden && extras?.secondary?.words.length
      ? new CaptionRenderer(
          extras.secondary.words,
          {
            ...settings,
            preset: settings.preset === "cam" ? "sade" : settings.preset,
            background: settings.background === "glass" ? "shadow" : settings.background,
            size: Math.max(0.024, settings.size * 0.78),
            textColor: "#E5E7EB",
            voiceEmphasis: false,
            kinetic: { ...DEFAULT_KINETIC, ...settings.kinetic, on: false },
          },
          width,
          height,
          new Float32Array(0),
          extras.secondary.lang,
          null,
        )
      : null;
  const cover = extras?.cover ?? null;
  const destroyLayers = () => {
    captions?.destroy();
    kinetic?.destroy();
    secondary?.destroy();
    if (kinetic) disposeStage3D();
  };
  if (!secondary && !cover) {
    return {
      draw: (at, levels) => (kinetic ? kinetic.frame(at, levels) : (captions?.frame(at) ?? null)),
      destroy: destroyLayers,
    };
  }
  const combined = new OffscreenCanvas(width, height);
  const ctx = combined.getContext("2d")!;
  const gap = Math.max(8, Math.round(height * 0.014));

  const drawCover = () => {
    if (!cover) return;
    const img = cover.image;
    const maxSide = Math.round(Math.min(width, height) * Math.min(0.75, Math.max(0.15, cover.size)));
    const scale = maxSide / Math.max(img.width, img.height);
    const cw = Math.round(img.width * scale);
    const ch = Math.round(img.height * scale);
    const x = Math.round((width - cw) / 2);
    const cy = settings.hidden ? height * 0.5 : settings.position === "top" ? height * 0.58 : height * 0.4;
    const y = Math.round(cy - ch / 2);
    const r = Math.max(8, Math.round(Math.min(cw, ch) * 0.055));
    const rounded = () => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + cw, y, x + cw, y + ch, r);
      ctx.arcTo(x + cw, y + ch, x, y + ch, r);
      ctx.arcTo(x, y + ch, x, y, r);
      ctx.arcTo(x, y, x + cw, y, r);
      ctx.closePath();
    };
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = Math.round(maxSide * 0.12);
    ctx.shadowOffsetY = Math.round(maxSide * 0.03);
    rounded();
    ctx.fillStyle = "rgba(0, 0, 0, 0.6)";
    ctx.fill();
    ctx.restore();

    ctx.save();
    rounded();
    ctx.clip();
    ctx.drawImage(img, x, y, cw, ch);
    ctx.restore();

    ctx.save();
    rounded();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = Math.max(1.5, Math.round(maxSide * 0.004));
    ctx.stroke();
    ctx.restore();
  };

  const blitCaption = (img: CaptionImage, yOverride?: number) => {
    const cx = img.x + img.w / 2;
    const cy = (yOverride ?? img.y) + img.h / 2;
    const w = img.w * img.scale;
    const h = img.h * img.scale;
    ctx.drawImage(img.source, cx - w / 2, cy - h / 2, w, h);
  };

  let lastKey = "";
  let cached: CaptionImage | null = null;
  return {
    draw: (at, levels) => {
      const pri = kinetic ? kinetic.frame(at, levels) : (captions?.frame(at) ?? null);
      const sec = secondary?.frame(at) ?? null;
      if (!cover && !pri && !sec) return null;
      const key = `${cover ? "c" : ""}|${pri?.key ?? ""}|${sec?.key ?? ""}`;
      if (key === lastKey && cached) return cached;
      lastKey = key;
      ctx.clearRect(0, 0, width, height);
      drawCover();
      if (sec) {
        const secY = pri
          ? settings.position === "top"
            ? pri.y + pri.h + gap
            : Math.max(gap, pri.y - sec.h - gap)
          : sec.y;
        blitCaption(sec, secY);
      }
      if (pri) blitCaption(pri);
      cached = { source: combined, key, x: 0, y: 0, w: width, h: height, scale: 1, panel: null, frameW: width, frameH: height };
      return cached;
    },
    destroy: () => {
      destroyLayers();
      combined.width = 0;
      combined.height = 0;
      cached = null;
    },
  };
}

async function emitPreview(
  jobId: number,
  canvas: OffscreenCanvas,
  mime: "image/png" | "image/jpeg",
  started: number,
) {
  const blob = await canvas.convertToBlob({ type: mime, quality: 0.92 });
  const ext = mime === "image/jpeg" ? "jpg" : "png";
  const file = new File([blob], `preview.${ext}`, { type: mime });
  post({ type: "done", jobId, file, saved: null, size: blob.size, elapsed: (performance.now() - started) / 1000 });
}

async function burn(
  jobId: number,
  file: File,
  words: Word[],
  settings: CaptionSettings,
  bands: Float32Array,
  loudness: Float32Array,
  lang: string,
  speakers: string[] | null,
  faces: Faces | null,
  dub: DubMix | null,
  logo: LogoLayer | null,
  photo: ImageBitmap | null,
  photoVideo: Blob | null,
  encode: Encode,
  sink: Sink,
  handle: FileSystemFileHandle | null,
  extras?: BurnExtras,
) {
  const started = performance.now();
  // The 2D canvas in a worker only sees fonts registered on the worker.
  await loadCaptionFont(settings.font, self.fonts, settings.italic);
  const input = openInput(file);
  let delegated = false;
  let canvas: OffscreenCanvas | null = null;
  let compositor: Compositor | null = null;
  let overlay: OverlayHandle | null = null;
  try {
    const track = await input.getPrimaryVideoTrack();
    // A video used for its sound is drawn as an audio file is.
    if (!track || settings.picture === "hidden") {
      delegated = true;
      return await burnAudio(jobId, input, words, settings, bands, loudness, lang, speakers, dub, logo, photo, photoVideo, encode, sink, handle, started, extras);
    }
    if (!(await track.canDecode())) throw new Error(W.videoCodec(track.codec ?? W.unknownCodec));

    // Rotation is baked into the frames (allowRotationMetadata: false below),
    // so the canvas uses the displayed size (or the crop's), or the chosen smaller one
    // (mediabunny rotates, crops and resizes the frames before process). Encoders want even dimensions.
    const { crop, fit } = encode;
    // A crop that moves is drawn by the compositor from the whole picture, decoded at its own size.
    const follow = encode.follow ?? null;
    const width = encode.size?.width ?? crop?.width ?? track.displayWidth & ~1;
    const height = encode.size?.height ?? crop?.height ?? track.displayHeight & ~1;
    // A fitted picture is decoded at the size it takes up in the frame.
    const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
    const pictureW = fit ? even(fit.dst.w * width) : follow ? track.displayWidth & ~1 : width;
    const pictureH = fit ? even(fit.dst.h * height) : follow ? track.displayHeight & ~1 : height;
    canvas = new OffscreenCanvas(width, height);
    compositor = await createCompositor(canvas);
    compositor.setPlacement(fit);
    compositor.setLogo(logo);
    const picture = shownPicture(settings, true);
    overlay = await overlayLayer(words, settings, width, height, loudness, lang, speakers, picture, extras, faces);
    const drawOverlay = overlay.draw;
    compositor.setBlur(picture === "blur");

    const t0 = encode.trim?.start ?? 0;
    const span = { start: t0, end: encode.trim?.end ?? Infinity };
    const kept = encode.cuts?.length ? keptParts(span, encode.cuts) : null;

    if (extras?.previewAt) {
      try {
        const dur = await input.computeDuration();
        const maxOut = kept ? keptLength(kept) : Math.max(0, Math.min(span.end, dur) - t0);
        const outTime = Math.min(Math.max(0, extras.previewAt.time), Math.max(0, maxOut - 0.05));
        const at = kept ? toFile(outTime, kept) : t0 + outTime;
        const sampleSink = new VideoSampleSink(track);
        const sample = await sampleSink.getSample(at);
        if (!sample) throw new Error(W.noPreviewFrame);
        try {
          const rawFrame = sample.toVideoFrame();
          try {
            if (follow) {
              compositor.setPlacement(placementAt(follow, at));
              compositor.render(rawFrame, drawOverlay(at, levelsAt(bands, at)));
            } else if (crop) {
              const c = new OffscreenCanvas(pictureW, pictureH);
              try {
                c.getContext("2d")!.drawImage(rawFrame, crop.left, crop.top, crop.width, crop.height, 0, 0, pictureW, pictureH);
                const croppedFrame = new VideoFrame(c, { timestamp: 0 });
                try {
                  compositor.render(croppedFrame, drawOverlay(at, levelsAt(bands, at)));
                } finally {
                  croppedFrame.close();
                }
              } finally {
                c.width = 0;
                c.height = 0;
              }
            } else {
              compositor.render(rawFrame, drawOverlay(at, levelsAt(bands, at)));
            }
          } finally {
            rawFrame.close();
          }
        } finally {
          sample.close();
        }
        await emitPreview(jobId, canvas, extras.previewAt.mime, started);
      } finally {
        await sink.discard();
      }
      return;
    }

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: sink.fastStart }), target: sink.target });
    // Mono stays mono; anything wider is mixed down to stereo, so the dub is not spread over surround channels.
    const channels = Math.min(2, (await input.getPrimaryAudioTrack())?.numberOfChannels ?? 1);
    let frames = 0;
    // Samples reach process at output time; captions and the dub go by the file's.
    // With a jump cut, what is kept of the trim (or the file), and the output's sound written so far.
    const bleeps = encode.bleeps?.length ? encode.bleeps : null;
    const clock = { frames: 0 };
    const outCanvas = canvas;
    const activeCompositor = compositor;
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      ...(encode.trim && { trim: encode.trim }),
      video: {
        codec: encode.codec,
        bitrate: quality(encode),
        forceTranscode: true,
        allowRotationMetadata: false,
        ...(crop && !follow && { crop }),
        hardwareAcceleration: acceleration(encode),
        // Raised, every output frame comes through process with its own time, so the text is drawn for each.
        ...(encode.fps && { frameRate: encode.fps }),
        width: pictureW,
        height: pictureH,
        fit: "fill",
        processedWidth: width,
        processedHeight: height,
        process: (sample) => {
          const at = sample.timestamp + t0;
          if (kept && !isKept(at, kept)) return null;
          const frame = sample.toVideoFrame();
          try {
            if (follow) activeCompositor.setPlacement(placementAt(follow, at));
            activeCompositor.render(frame, drawOverlay(at, levelsAt(bands, at)));
          } finally {
            frame.close();
          }
          frames++;
          // Moved up past the cuts before it.
          return kept ? new VideoSample(outCanvas, { timestamp: toOutput(at, kept), duration: sample.duration }) : outCanvas;
        },
      },
      // The file's audio, resampled to the dub's rate, with the dub mixed in; the cuts taken out.
      audio:
        dub || kept || bleeps
          ? {
              ...(dub && { numberOfChannels: channels, sampleRate: DUB_RATE }),
              forceTranscode: true,
              process: (sample) => {
                // The file's own sound is bleeped before the dub goes over it.
                const heard = bleeps ? bleepSample(sample, bleeps, t0) : sample;
                const mixed = dub ? mixDub(heard, dub, t0) : heard;
                if (heard !== sample && heard !== mixed) heard.close();
                if (!kept) return mixed;
                const parts = cutAudio(mixed, t0, kept, span, clock);
                if (mixed !== sample) mixed.close();
                return parts;
              },
            }
          : undefined,
    });
    if (!conversion.isValid) {
      const why = conversion.discardedTracks.map((d) => d.reason).join(", ");
      throw new Error(W.cannotConvert(why));
    }
    conversion.onProgress = (progress) => {
      const sec = (performance.now() - started) / 1000;
      post({ type: "progress", jobId, progress, fps: frames / sec });
    };
    running.set(jobId, conversion);
    if (cancelled.has(jobId)) await conversion.cancel();
    await conversion.execute();
    if (conversion.state === "canceled") {
      await sink.discard();
      post({ type: "cancelled", jobId });
      return;
    }
    await finish(jobId, sink, handle, started);
  } finally {
    if (!delegated) {
      running.delete(jobId);
      overlay?.destroy();
      compositor?.destroy();
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      input.dispose();
    }
  }
}

async function openBgVideo(blob: Blob) {
  const input = openInput(blob);
  const track = await input.getPrimaryVideoTrack();
  if (!track || !(await track.canDecode())) {
    input.dispose();
    return null;
  }
  const sink = new VideoSampleSink(track);
  let iter: AsyncGenerator<VideoSample, void, unknown> | null = null;
  let current: { sample: VideoSample; time: number } | null = null;
  let next: { sample: VideoSample; time: number } | null = null;
  let offset = 0;
  let cycleEnd = 0;

  const normalize = async (s: VideoSample): Promise<VideoSample> => {
    if (!s.rotation && !s.flip) return s;
    const rotated = await s.transform({});
    s.close();
    return rotated;
  };

  const pull = async (): Promise<{ sample: VideoSample; time: number } | null> => {
    iter ??= sink.samples();
    let r = await iter.next();
    if (r.done) {
      if (cycleEnd <= offset) return null;
      offset = cycleEnd;
      iter = sink.samples();
      r = await iter.next();
      if (r.done) return null;
    }
    const sample = await normalize(r.value);
    const t = offset + Math.max(0, sample.timestamp);
    cycleEnd = Math.max(cycleEnd, t + Math.max(1 / 60, sample.duration));
    return { sample, time: t };
  };

  return {
    frameAt: async (time: number): Promise<VideoFrame | null> => {
      if (!current) current = await pull();
      if (!current) return null;
      if (!next) next = await pull();
      while (next && next.time <= time + 1e-4) {
        current.sample.close();
        current = next;
        next = await pull();
      }
      return current.sample.toVideoFrame();
    },
    close: async () => {
      current?.sample.close();
      next?.sample.close();
      current = null;
      next = null;
      const it = iter;
      iter = null;
      await it?.return();
      input.dispose();
    },
  };
}

async function burnAudio(
  jobId: number,
  input: Input,
  words: Word[],
  settings: CaptionSettings,
  bands: Float32Array,
  loudness: Float32Array,
  lang: string,
  speakers: string[] | null,
  dub: DubMix | null,
  logo: LogoLayer | null,
  photo: ImageBitmap | null,
  photoVideo: Blob | null,
  encode: Encode,
  sink: Sink,
  handle: FileSystemFileHandle | null,
  started: number,
  extras?: BurnExtras,
) {
  let canvas: OffscreenCanvas | null = null;
  let compositor: Compositor | null = null;
  let overlay: OverlayHandle | null = null;
  let bgVideo: Awaited<ReturnType<typeof openBgVideo>> = null;
  try {
    const audio = await input.getPrimaryAudioTrack();
    if (!audio) throw new Error(W.noAudioTrack);
    if (!(await audio.canDecode())) throw new Error(W.audioCodec(audio.codec ?? W.unknownCodec));
    const codec = await getFirstEncodableAudioCodec(["aac", "opus"], {
      numberOfChannels: audio.numberOfChannels,
      sampleRate: audio.sampleRate,
    });
    if (!codec && !extras?.previewAt) throw new Error(W.noAudioEncoder);

    const { width, height } = encode.size ?? AUDIO_VIDEO;
    const fps = encode.fps ?? AUDIO_VIDEO.fps;
    canvas = new OffscreenCanvas(width, height);
    compositor = await createCompositor(canvas);
    compositor.setLogo(logo);
    // The photo in place of the aura, when it is picked.
    const ground = shownPhoto(settings, !!photo);
    compositor.setBlur(ground === "blur");
    overlay = await overlayLayer(words, settings, width, height, loudness, lang, speakers, ground, extras);
    const drawOverlay = overlay.draw;
    const palette = paletteById(settings.aura).colors;
    // The part written: t0..t1 of the file, written from 0:00, less the cuts.
    const t0 = encode.trim?.start ?? 0;
    const t1 = Math.min(encode.trim?.end ?? Infinity, await input.computeDuration());
    const span = { start: t0, end: t1 };
    const kept = keptParts(span, encode.cuts ?? []);
    const duration = keptLength(kept);
    bgVideo = ground && photo && photoVideo ? await openBgVideo(photoVideo) : null;

    if (extras?.previewAt) {
      try {
        const time = Math.min(Math.max(0, extras.previewAt.time), Math.max(0, duration - 0.05));
        const at = toFile(time, kept);
        const levels = levelsAt(bands, at);
        const bgFrame = bgVideo ? await bgVideo.frameAt(time) : null;
        try {
          compositor.render(
            ground && photo
              ? { kind: "photo", image: photo, video: bgFrame, layout: photoLayoutOf(settings) }
              : {
                  kind: "aura",
                  time: at,
                  levels,
                  palette,
                  style: settings.auraStyle ?? "aura",
                  history: usesHistory(settings.auraStyle) ? historyAt((s) => levelsAt(bands, s), at) : undefined,
                },
            drawOverlay(at, levels),
          );
        } finally {
          bgFrame?.close();
        }
        await emitPreview(jobId, canvas, extras.previewAt.mime, started);
      } finally {
        await sink.discard();
      }
      return;
    }

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: sink.fastStart }), target: sink.target });
    const video = new CanvasSource(canvas, {
      codec: encode.codec,
      bitrate: quality(encode),
      keyFrameInterval: 2,
      hardwareAcceleration: acceleration(encode),
    });
    const sound = new AudioSampleSource({ codec: codec!, bitrate: QUALITY_HIGH });
    output.addVideoTrack(video, { frameRate: fps });
    output.addAudioTrack(sound);
    let stop = cancelled.has(jobId);
    running.set(jobId, {
      cancel: async () => {
        stop = true;
      },
    });

    let frame = 0;
    const totalFrames = Math.ceil(duration * fps);
    const activeCompositor = compositor;
    const renderUntil = async (t: number) => {
      for (; frame < totalFrames && frame / fps < t && !stop; frame++) {
        const time = frame / fps;
        const at = toFile(time, kept);
        const levels = levelsAt(bands, at);
        const bgFrame = bgVideo ? await bgVideo.frameAt(time) : null;
        try {
          activeCompositor.render(
            ground && photo
              ? { kind: "photo", image: photo, video: bgFrame, layout: photoLayoutOf(settings) }
              : {
                  kind: "aura",
                  time: at,
                  levels,
                  palette,
                  style: settings.auraStyle ?? "aura",
                  history: usesHistory(settings.auraStyle) ? historyAt((s) => levelsAt(bands, s), at) : undefined,
                },
            drawOverlay(at, levels),
          );
        } finally {
          bgFrame?.close();
        }
        await video.add(time, 1 / fps);
      }
      const sec = (performance.now() - started) / 1000;
      post({ type: "progress", jobId, progress: Math.min(1, frame / Math.max(1, totalFrames)), fps: frame / Math.max(1e-3, sec) });
    };

    await output.start();
    // Interleave: draw the frames up to the end of each audio sample.
    const clock = { frames: 0 };
    for await (const sample of new AudioSampleSink(audio).samples(t0, t1)) {
      let heard: AudioSample | null = null;
      let mixed: AudioSample | null = null;
      let parts: AudioSample[] = [];
      let sampleRate = sample.sampleRate;
      let hadParts = false;
      try {
        if (stop) break;
        // At the file's time (the sink's), the dub mixed in; then cut to the kept parts at the sample
        // (the first may begin before the trim, the last end after it) and timed from 0:00.
        heard = encode.bleeps?.length ? bleepSample(sample, encode.bleeps, 0) : sample;
        mixed = dub ? mixDub(heard, dub, 0) : heard;
        parts = cutAudio(mixed, 0, kept, span, clock);
        hadParts = parts.length > 0;
        if (hadParts) sampleRate = parts[0].sampleRate;
        for (const part of parts) {
          await sound.add(part);
        }
      } finally {
        for (const part of parts) part.close();
        if (heard && heard !== sample && heard !== mixed) heard.close();
        if (mixed && mixed !== sample) mixed.close();
        sample.close();
      }
      if (stop) break;
      if (hadParts) await renderUntil(clock.frames / sampleRate);
    }
    if (!stop) await renderUntil(Infinity);
    if (stop) {
      await output.cancel();
      await sink.discard();
      post({ type: "cancelled", jobId });
      return;
    }
    await output.finalize();
    await finish(jobId, sink, handle, started);
  } finally {
    running.delete(jobId);
    await bgVideo?.close();
    overlay?.destroy();
    compositor?.destroy();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    input.dispose();
  }
}

self.onmessage = (ev: MessageEvent<ToRender>) => {
  const m = ev.data;
  if (m.type === "cancel") {
    markCancelled(m.jobId);
    // Before the encoder stops, so the half-written file is thrown away rather than saved.
    sinks.get(m.jobId)?.cancel();
    void running.get(m.jobId)?.cancel();
    return;
  }
  const run = async () => {
    try {
      if (cancelled.has(m.jobId)) {
        post({ type: "cancelled", jobId: m.jobId });
        return;
      }
      // The previous render's download link is gone once a new one starts.
      await clearRenders();
      const sink = await openSink(m.handle);
      sinks.set(m.jobId, sink);
      if (cancelled.has(m.jobId)) {
        sink.cancel();
        await sink.discard();
        post({ type: "cancelled", jobId: m.jobId });
        return;
      }
      if (m.userFont) addUserFont(m.userFont);
      await burn(
        m.jobId,
        m.file,
        m.words,
        m.settings,
        m.bands,
        m.loudness,
        m.lang,
        m.speakers,
        m.faces ?? null,
        m.dub,
        m.logo,
        m.photo,
        m.photoVideo,
        m.encode,
        sink,
        m.handle,
        m.extras,
      );
    } catch (e) {
      await sinks.get(m.jobId)?.discard();
      if (cancelled.has(m.jobId)) post({ type: "cancelled", jobId: m.jobId });
      else post({ type: "error", jobId: m.jobId, message: e instanceof Error ? e.message : String(e) });
    } finally {
      m.logo?.image.close();
      m.photo?.close();
      m.extras?.cover?.image.close();
      cancelled.delete(m.jobId);
      sinks.delete(m.jobId);
    }
  };
  jobQueue = jobQueue.then(run, run);
};
