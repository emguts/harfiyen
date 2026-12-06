// Captioned video drawn by the web app's own render worker (src/chrome.ts), for the looks ffmpeg and libass cannot
// draw: the glass caption, the aura, kinetic typography. The framing, the dub and the jump cut are worked out here,
// as in captions.ts; the worker does the drawing, the sound mix and the encoding.

import { statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { Corner } from "../../src/captions/style";
import { cropFor, framing, RATIO, type Crop, type Placement } from "../../src/lib/crop";
import { facesOnFrame } from "../../src/faces/avoid";
import type { Follow } from "../../src/faces/reframe";
import { canFollow, followPath, matchSpeakers, placementAt, talkByMouth } from "../../src/faces/reframe";
import { censorWords, type Censor } from "../../src/lib/bleep";
import { wordsOutside } from "../../src/lib/cuts";
import { wordsIn } from "../../src/lib/trim";
import type { Encode } from "../../src/worker/render.worker";
import type { BurnJob } from "../render-host/host";
import type { MediaInfo } from "./audio";
import { CROP_CENTER, type RenderOptions } from "./captions";
import { renderInChrome, type Inputs, type StreamInput } from "./chrome";
import { dubWavPath } from "./dub";
import { transcriptLang } from "./lang";
import type { Progress } from "./pipeline";
import { prepareRender } from "./renderPrep";
import type { Transcript } from "./transcript";

/** The looks only the app's renderer draws, and the settings to start from. All of it is the app's own vocabulary. */
export interface ChromeStyle {
  /** The project's caption settings as the app saved them. */
  settings?: Record<string, unknown>;
  /** One of the app's presets (klasik, karaoke, dolgu, akis, odak, vurgu, pop, tek, netles, sade, cam). */
  preset?: string;
  /** Settings asked for by hand, in the app's field names. */
  patch: Record<string, unknown>;
  /** Kinetic typography in place of the captions; missing keeps the captions (or the project's kinetic). */
  kinetic?: { style?: string; palette?: string; backdrop?: "stage" | "aura" };
  /** "video" keeps the picture, "blur" blurs and darkens it, "aura" replaces it with the aura. */
  picture?: "video" | "blur" | "aura";
  /** A TTF, OTF, WOFF or WOFF2 file to draw the captions with. */
  fontFile?: string;
  /** Corner logo image and its placement. */
  logo?: { file: string; corner: Corner; size: number; opacity: number };
  /** Background photo in place of the aura, and whether to blur and darken it. */
  photo?: { file: string; blur?: boolean; frame?: "tint" | "solid" | "blur"; frameColor?: string; frameSize?: number };
  /** Centered album cover card drawn over the aura/background. */
  cover?: { file: string; size: number };
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

const VIDEO_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
};

function checkImageStream(file: string, maxBytes: number, tooBig: string, badExt: string): StreamInput {
  const type = IMAGE_TYPES[extname(file).toLowerCase()];
  if (!type) throw new Error(badExt);
  const { size } = statSync(file);
  if (size > maxBytes) throw new Error(tooBig);
  return { file, type };
}

function checkPhotoOrVideoStream(file: string): StreamInput {
  const ext = extname(file).toLowerCase();
  const imgType = IMAGE_TYPES[ext];
  const vidType = VIDEO_TYPES[ext];
  const type = imgType ?? vidType;
  if (!type) throw new Error("Arka plan medyası fotoğraf (JPEG, PNG, WebP, SVG) ya da video (MP4, WebM, MOV) olmalı.");
  const { size } = statSync(file);
  if (vidType && size > 250 * 1024 * 1024) throw new Error("Video çok büyük (250 MB üstü).");
  if (imgType && size > 25 * 1024 * 1024) throw new Error("Fotoğraf çok büyük (25 MB üstü).");
  return { file, type };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The frame, the slice and the fitted picture for the worker, the way the app's export builds them (src/lib/crop.ts). */
function frameFor(
  o: RenderOptions,
  info: MediaInfo,
  noPicture: boolean,
): Pick<Encode, "size" | "crop" | "fit"> & { out: { width: number; height: number }; slice: Crop | null; placement: Placement | null } {
  const scaled = (size: { width: number; height: number }) =>
    o.width ? { width: even(o.width), height: even((o.width * size.height) / size.width) } : size;
  if (noPicture) {
    // No picture to cut: the aura (or the kinetic stage) is drawn on a frame of the shape, 1080 on its short side.
    const ratio = o.aspect ? RATIO[o.aspect] : 16 / 9;
    const size = scaled(ratio >= 1 ? { width: even(1080 * ratio), height: 1080 } : { width: 1080, height: even(1080 / ratio) });
    return { size: o.aspect || o.width ? size : null, crop: null, fit: null, out: size, slice: null, placement: null };
  }
  const own = { width: even(info.width), height: even(info.height) };
  let crop: Crop | null = null;
  if (o.cropBox && o.fit === "fill") {
    crop = { aspect: o.aspect ?? "free", ...o.cropBox, fit: "fill", backdrop: "blur" };
  } else if (o.aspect) {
    const center = o.cropPosition ? CROP_CENTER[o.cropPosition] : { cx: 0.5, cy: 0.5 };
    crop = { ...cropFor(o.aspect, info.width, info.height, center.cx, center.cy), fit: o.fit, backdrop: o.backdrop ?? "blur" };
  }
  if (!crop) return { size: o.width ? scaled(own) : null, crop: null, fit: null, out: scaled(own), slice: null, placement: null };
  const frame = framing(crop, info.width, info.height);
  const size = scaled(frame.size);
  if (frame.none && !o.width) return { size: null, crop: null, fit: null, out: own, slice: null, placement: null };
  return { size, crop: frame.crop, fit: frame.crop ? null : frame.placement, out: size, slice: crop, placement: frame.none ? null : frame.placement };
}

/** Bitrate for the encoder from the tool's crf: 0.1 bits a pixel at crf 20, double for every 6 below. */
function bitrateFor(out: { width: number; height: number }, crf: number, hevc: boolean) {
  const bpp = 0.1 * 2 ** ((20 - crf) / 6) * (hevc ? 0.7 : 1);
  return Math.round(Math.min(80e6, Math.max(500e3, out.width * out.height * 30 * bpp)));
}

export async function renderChrome(
  t: Transcript,
  o: RenderOptions,
  c: ChromeStyle,
  progress: Progress,
): Promise<{ output: string; seconds: number; cuts: number; size: string; dubbed: boolean; notes: string[]; gpu: string }> {
  const wantNoPicture =
    c.picture === "aura" ||
    !!c.photo ||
    (c.picture === undefined && (!!c.cover || !!c.kinetic?.backdrop || !!c.patch.aura || !!c.patch.auraStyle));
  const projectKinetic = !c.preset && !o.hidden && (c.settings as { kinetic?: { on?: boolean } } | undefined)?.kinetic?.on === true;
  const kineticOn = !!c.kinetic || projectKinetic;

  let noPicture = false;
  let wantBands = false;
  let loud = false;

  const prep = await prepareRender(
    t,
    o,
    ({ info, followed }) => {
      noPicture =
        !info.hasVideo ||
        wantNoPicture ||
        (c.picture === undefined && (c.settings as { picture?: string } | undefined)?.picture === "hidden");
      const emphasisWanted = !!(o.emphasis ?? c.patch.voiceEmphasis ?? (c.settings as { voiceEmphasis?: boolean } | undefined)?.voiceEmphasis);
      loud = !o.hidden && emphasisWanted && !followed;
      wantBands = kineticOn || (noPicture && !c.photo);
      return {
        wantBands,
        wantLoudness: loud,
        vocalsLoudness: Boolean(t.vocals && loud),
      };
    },
    progress,
    0.15,
  );
  const { info, span, words, secondaryWords, dub, cuts, length, bleeps, bands, loudness, notes } = prep;

  const patch: Record<string, unknown> = {
    ...c.patch,
    ...(noPicture ? { picture: "hidden" } : c.picture && { picture: c.picture }),
    ...(c.photo
      ? {
          photo: true,
          ...(c.photo.blur !== undefined && { photoBlur: c.photo.blur }),
          photoFrame: c.photo.frame,
          ...(c.photo.frameColor && { photoFrameColor: c.photo.frameColor }),
          ...(c.photo.frameSize !== undefined && { photoFrameSize: c.photo.frameSize }),
        }
      : { photo: false }),
    ...(o.hidden !== undefined && { hidden: o.hidden }),
    ...(o.emphasis && { voiceEmphasis: true }),
  };
  // On the aura or a photo, the kinetic stage must not draw its own dark ground over it unless "stage" was asked for.
  const wantAuraBackdrop = !c.kinetic?.backdrop && (c.picture === "aura" || !!c.photo || !!c.patch.aura || !!c.patch.auraStyle);
  const kinetic =
    c.kinetic || (projectKinetic && wantAuraBackdrop ? {} : undefined);
  const jobKinetic = kinetic ? { ...kinetic, ...(wantAuraBackdrop && { backdrop: "aura" as const }) } : undefined;

  const inputs: Inputs = { source: t.source! };
  if (c.logo) {
    inputs.logo = checkImageStream(
      c.logo.file,
      10 * 1024 * 1024,
      "Logo dosyası çok büyük (10 MB üstü).",
      "Logo resmi PNG, SVG, WebP ya da JPEG olmalı.",
    );
  }
  if (c.photo) {
    inputs.photo = checkPhotoOrVideoStream(c.photo.file);
  }
  if (c.cover) {
    inputs.cover = checkImageStream(
      c.cover.file,
      25 * 1024 * 1024,
      "Kapak görseli çok büyük (25 MB üstü).",
      "Kapak görseli JPEG, PNG, WebP ya da SVG olmalı.",
    );
  }
  if (wantBands && bands) inputs.bands = bands;
  if (loud && loudness) inputs.loudness = loudness;
  // 44-byte WAV header skipped via stream offset, streaming 16-bit mono PCM at 48 kHz directly from disk.
  if (dub) inputs.dub = { file: dubWavPath(t.id), offset: 44 };
  if (c.fontFile) inputs.font = { file: c.fontFile };

  const frame = frameFor(o, info, noPicture);
  const hevc = o.codec === "hevc";
  const names = o.speakerNames === false ? null : (t.speakers?.names ?? null);
  // Only the trimmed part's words (less cut fillers), so no caption line reaches outside it.
  // Bleeped words: stars, mosaic, bar, left out or shown as they are. The kinetic stage has no mosaic or bar, so stars there.
  const asked = (c.patch.censor ?? (c.settings as { censor?: unknown } | undefined)?.censor) as Censor | undefined;
  const censor: Censor = asked && ["stars", "blur", "bar", "hide", "off"].includes(asked) ? asked : "stars";
  const drawnCensor: Censor = kineticOn && (censor === "blur" || censor === "bar") ? "stars" : censor;
  const shownWords = censorWords(wordsOutside(wordsIn(words, t.range ?? null), cuts), drawnCensor);
  const shownSecondary = secondaryWords
    ? {
        words: censorWords(wordsOutside(wordsIn(secondaryWords, t.range ?? null), cuts), drawnCensor),
        lang: transcriptLang(t.lang, t.detectedLang),
      }
    : undefined;
  const previewAt =
    o.previewAt !== undefined
      ? {
          time: o.previewAt,
          mime: (/\.jpe?g$/i.test(o.output) ? "image/jpeg" : "image/png") as "image/png" | "image/jpeg",
        }
      : undefined;
  // Faces: a crop that follows whoever speaks, and the captions kept off the faces as they fall on the frame.
  let follow: Follow | null = null;
  if (o.faces && o.follow && frame.crop && frame.slice && canFollow({ ...frame.slice, follow: true })) {
    const sp = t.speakers && t.speakers.names.length > 1 ? t.speakers : null;
    const match = sp ? matchSpeakers(o.faces, sp) : null;
    const talks = match ? null : talkByMouth(o.faces, t.words);
    follow = followPath(o.faces, frame.slice, match ? sp : null, match?.face ?? null, talks);
  } else if (o.follow) {
    notes.push("Konuşmacıyı takip eden kadraj için yüzler ve kırpma gerekir; kadraj sabit kaldı.");
  }
  const faceBoxes = o.faces ? facesOnFrame(o.faces, follow ? (x: number) => placementAt(follow!, x) : frame.placement) : null;

  const job = (encoder: Encode["encoder"]): BurnJob => ({
    words: shownWords,
    secondary: shownSecondary,
    settings: c.settings as BurnJob["settings"],
    preset: c.preset as BurnJob["preset"],
    patch: patch as BurnJob["patch"],
    font: c.fontFile ? { name: basename(c.fontFile) } : undefined,
    logo: c.logo ? { corner: c.logo.corner, size: c.logo.size, opacity: c.logo.opacity } : undefined,
    photo: !!c.photo,
    cover: c.cover ? { size: c.cover.size } : undefined,
    previewAt,
    kinetic: jobKinetic as BurnJob["kinetic"],
    lang: o.language === "translation" || o.language === "both" ? t.translation!.lang : transcriptLang(t.lang, t.detectedLang),
    speakers: names,
    dub: dub ? { original: Math.min(0.5, Math.max(0, o.original ?? 0)) } : undefined,
    bands: wantBands,
    loudness: loud,
    faces: faceBoxes,
    encode: {
      codec: hevc ? "hevc" : "avc",
      bitrate: bitrateFor(frame.out, o.crf, hevc),
      encoder,
      size: frame.size,
      crop: frame.crop,
      fit: frame.fit,
      follow,
      trim: t.range ? { start: span.start, end: span.end } : null,
      cuts: cuts.length ? cuts : null,
      bleeps: bleeps.length ? bleeps : null,
    },
  });

  const writing = (s: number, m?: string) => progress(0.15 + 0.85 * s, m);
  let result;
  try {
    result = await renderInChrome(job("hardware"), inputs, o.output, writing);
  } catch (e) {
    // No hardware encoder for this size or codec: the browser's own choice, which may be the processor's.
    if (!/encod|codec|hardware/i.test(e instanceof Error ? e.message : String(e))) throw e;
    notes.push("Donanım kodlayıcı kullanılamadı; tarayıcının kendi seçimiyle yazıldı (daha yavaş olabilir).");
    result = await renderInChrome(job(null), inputs, o.output, writing);
  }
  progress(1);
  if (result.fontMissing) notes.push(`Yazı tipinde şu Türkçe harfler yok: ${result.fontMissing}; bunlar yedek yazı tipiyle çizildi.`);
  const size = frame.out;
  return { output: o.output, seconds: length, cuts: cuts.length, size: `${size.width}x${size.height}`, dubbed: !!dub, notes, gpu: result.gpu };
}
