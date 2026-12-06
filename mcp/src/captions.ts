// Captioned video with ffmpeg and libass. The web app draws its eleven styles on the GPU; here nine of them, without the glass and the
// kinetic ones, are written as an ASS file and burned in, optionally with the jump cut and a crop to a social aspect ratio.

import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { loudWords } from "../../src/captions/emphasis";
import { BLEEP_HZ, BLEEP_LEVEL, censorWords, type Censor } from "../../src/lib/bleep";
import { wordsThrough, type JumpCut, type Kept } from "../../src/lib/cuts";
import { hasDottedI, transcriptLang } from "../../src/lib/lang";
import {
  CROP_CENTER,
  DEFAULT_CAPTIONS,
  toAss,
  type Aspect,
  type CaptionOptions,
  type CaptionStyle,
  type CaptionWord,
  type CropPosition,
  type Position,
} from "./ass";
import { ffmpeg } from "./audio";
import { dubWavPath } from "./dub";
import { prepareFontsDir, resolveFont } from "./fonts";
import type { Progress } from "./pipeline";
import { dubFor, prepareRender } from "./renderPrep";
import type { Transcript } from "./transcript";

export { CROP_CENTER, DEFAULT_CAPTIONS, dubFor, toAss };
export type { Aspect, CaptionOptions, CaptionStyle, CaptionWord, CropPosition, Position };

export interface RenderOptions {
  output: string;
  captions: CaptionOptions;
  /** Crop or fit to this ratio; missing keeps the file's. */
  aspect?: Aspect;
  /** "fill" crops the picture to the ratio, "fit" keeps all of it with bars. */
  fit: "fill" | "fit";
  /** What shows around a fitted picture. */
  backdrop?: "black" | "blur";
  /** The slice of the picture to keep, as fractions of it (fill); missing crops the middle. */
  cropBox?: { x: number; y: number; w: number; h: number };
  /** The project's faces (Chrome path): captions keep off them, and a following crop moves to whoever speaks. */
  faces?: import("../../src/faces").Faces;
  /** The crop slice follows whoever speaks (needs `faces` and `cropBox`). */
  follow?: boolean;
  /** Where to place the crop slice when filling an aspect ratio (default: orta). */
  cropPosition?: CropPosition;
  /** Names of the speakers above their lines; false leaves them out. */
  speakerNames?: boolean;
  /** What a bleeped word looks like in the captions (stars, bar and mosaic come out as stars here). Missing: stars. */
  censor?: Censor;
  /** Leave captions out of the video (a dub-only or jump-cut video). */
  hidden?: boolean;
  /** Takes quiet stretches out of the video. */
  jumpCut?: Partial<JumpCut>;
  /** "Sesle vurgula": words said louder than their surroundings are drawn bigger. */
  emphasis: boolean;
  /** A TTF/OTF to draw with instead of `captions.font`; its own family name is used. */
  fontFile?: string;
  /** The transcript's words, its translation, or both stacked (original on top, translation on bottom). */
  language: "transcript" | "translation" | "both";
  /** Effective language code of the captions (e.g. "tr", "en"); defaults to translation/transcript language. */
  lang?: string;
  /** When set, render a single preview frame (PNG/JPEG) at this output second instead of the full video. */
  previewAt?: number;
  /** The transcript's dub (the dub tool): false leaves it out; missing mixes it in when there is one. */
  dub?: boolean;
  /** How loud the file's own sound stays under the dub, 0 to 0.5. */
  original?: number;
  /** Captions in the dub's language take their times from the voice, as in the app; false keeps the words' own. */
  followDub?: boolean;
  codec: "h264" | "hevc";
  /** Constant rate factor: lower is better. */
  crf: number;
  /** Output width in pixels; missing keeps the source's (or the crop's). */
  width?: number;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

interface Geometry {
  /** The frame the captions are drawn on. */
  size: { w: number; h: number };
  /** The slice of the picture kept, in pixels; missing: the middle, or all of it. */
  crop?: { x: number; y: number; w: number; h: number };
}

/** Output frame and crop from the source's size and the options. */
function geometry(srcW: number, srcH: number, o: RenderOptions): Geometry {
  if (o.cropBox && o.fit === "fill") {
    const x = Math.min(Math.max(0, Math.round(o.cropBox.x * srcW)), srcW - 2);
    const y = Math.min(Math.max(0, Math.round(o.cropBox.y * srcH)), srcH - 2);
    // Even sizes, inside the picture.
    const w = Math.max(2, Math.min(srcW - x, Math.floor((o.cropBox.w * srcW) / 2) * 2));
    const h = Math.max(2, Math.min(srcH - y, Math.floor((o.cropBox.h * srcH) / 2) * 2));
    return { size: { w, h }, crop: { x, y, w, h } };
  }
  if (!o.aspect) return { size: { w: even(srcW), h: even(srcH) } };
  const [a, b] = o.aspect.split(":").map(Number);
  const r = a / b;
  // Fill crops to the ratio, fit adds bars around the whole picture.
  const crop = (srcW / srcH > r) === (o.fit === "fill");
  const size = crop ? { w: even(srcH * r), h: even(srcH) } : { w: even(srcW), h: even(srcW / r) };
  if (o.fit === "fill" && o.cropPosition && o.cropPosition !== "orta") {
    const { cx, cy } = CROP_CENTER[o.cropPosition];
    const x = Math.min(Math.max(0, Math.round(cx * srcW - size.w / 2)), Math.max(0, srcW - size.w));
    const y = Math.min(Math.max(0, Math.round(cy * srcH - size.h / 2)), Math.max(0, srcH - size.h));
    return { size, crop: { x, y, w: size.w, h: size.h } };
  }
  return { size };
}

/** Filter graph pieces: the kept parts joined, then the picture shaped, then captions. */
/** `mix`: the dub is input `index`; the file's own sound stays at `original` (0 to 1) under it. */
function graph(parts: Kept[], hasVideo: boolean, g: Geometry, out: { w: number; h: number }, o: RenderOptions, ass: string, fonts: string, mix?: { index: number; original: number }, bleeps: { start: number; end: number }[] = []) {
  const { size } = g;
  const pieces: string[] = [];
  // The file's sound with the bleeped stretches silenced and a tone put over them (file time, so before any cut).
  let audio = "[0:a]";
  if (bleeps.length) {
    const on = bleeps.map((r) => `between(t,${r.start.toFixed(3)},${r.end.toFixed(3)})`).join("+");
    const end = Math.ceil(bleeps[bleeps.length - 1].end + 1);
    const tone = `${BLEEP_LEVEL}*sin(2*PI*${BLEEP_HZ}*t)*gt(${on},0)`;
    pieces.push(
      `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=0:enable='gt(${on},0)'[aq]`,
      `aevalsrc='${tone}|${tone}':channel_layout=stereo:sample_rate=48000:duration=${end}[tone]`,
      `[aq][tone]amix=inputs=2:duration=first:normalize=0[ab]`,
    );
    audio = "[ab]";
  }
  const joined: string[] = [];
  parts.forEach((p, i) => {
    const t = `start=${p.start.toFixed(3)}:end=${p.end.toFixed(3)}`;
    if (hasVideo) {
      pieces.push(`[0:v]trim=${t},setpts=PTS-STARTPTS[v${i}]`);
      joined.push(`[v${i}]`);
    }
    const len = Math.max(0, p.end - p.start);
    const fadeIn = i > 0 && len > 0.03 ? ",afade=t=in:st=0:d=0.012" : "";
    const fadeOut = i < parts.length - 1 && len > 0.03 ? `,afade=t=out:st=${Math.max(0, len - 0.012).toFixed(3)}:d=0.012` : "";
    pieces.push(`${audio}atrim=${t},asetpts=PTS-STARTPTS${fadeIn}${fadeOut}[a${i}]`);
    joined.push(`[a${i}]`);
    if (mix) pieces.push(`[${mix.index}:a]atrim=${t},asetpts=PTS-STARTPTS[d${i}]`);
  });
  pieces.push(`${joined.join("")}concat=n=${parts.length}:v=${hasVideo ? 1 : 0}:a=1${hasVideo ? "[vc]" : ""}[ac]`);
  if (mix) {
    pieces.push(`${parts.map((_, i) => `[d${i}]`).join("")}concat=n=${parts.length}:v=0:a=1[dc]`);
    // At 0 the file's sound is gone; above it, it stays under the voice.
    if (mix.original > 0) pieces.push(`[ac]volume=${mix.original.toFixed(3)}[ao]`, `[ao][dc]amix=inputs=2:duration=longest:normalize=0[am]`);
    else pieces.push(`[ac]anullsink`, `[dc]anull[am]`);
  }
  let from = hasVideo ? "[vc]" : "[1:v]";
  const shape: string[] = [];
  if (hasVideo && g.crop) {
    shape.push(`crop=${g.crop.w}:${g.crop.h}:${g.crop.x}:${g.crop.y}`);
  } else if (hasVideo && o.aspect) {
    if (o.fit === "fill") shape.push(`crop=${size.w}:${size.h}`);
    else if (o.backdrop === "blur") {
      // The picture itself, enlarged to cover the frame and blurred, with the whole picture over it.
      const radius = Math.max(4, Math.round(Math.min(size.w, size.h) / 30));
      pieces.push(
        `${from}split=2[bg][fg]`,
        `[bg]scale=${size.w}:${size.h}:force_original_aspect_ratio=increase,crop=${size.w}:${size.h},boxblur=${radius}:3[bb]`,
        `[fg]scale=${size.w}:${size.h}:force_original_aspect_ratio=decrease[ff]`,
        `[bb][ff]overlay=(W-w)/2:(H-h)/2[fit]`,
      );
      from = "[fit]";
    } else {
      shape.push(`scale=${size.w}:${size.h}:force_original_aspect_ratio=decrease`, `pad=${size.w}:${size.h}:(ow-iw)/2:(oh-ih)/2:black`);
    }
  }
  if (out.w !== size.w) shape.push(`scale=${out.w}:${out.h}`);
  if (!o.hidden) {
    // Two-level ffmpeg filtergraph escaping inside single quotes: Level 1 sees \'\'' -> \' for Level 2 -> literal '.
    const quote = (p: string) => p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'\\''");
    shape.push(`ass='${quote(ass)}':fontsdir='${quote(fonts)}'`);
  }
  pieces.push(`${from}${shape.length ? shape.join(",") : "null"}[v]`);
  return pieces.join(";");
}

export async function renderCaptions(
  t: Transcript,
  o: RenderOptions,
  progress: Progress,
): Promise<{ output: string; seconds: number; cuts: number; size: string; dubbed: boolean; notes: string[] }> {
  const prep = await prepareRender(
    t,
    o,
    ({ followed }) => ({
      wantBands: false,
      wantLoudness: !o.hidden && o.emphasis && !followed,
    }),
    progress,
    0.1,
  );
  const { info, span, words, secondaryWords, dub, followed, cuts, parts, length, bleeps, loudness, notes } = prep;

  const src = info.hasVideo ? { w: info.width, h: info.height } : { w: 1920, h: 1080 };
  const g = geometry(src.w, src.h, o);
  const size = g.size;
  // The exact ratio, not the crop's rounded one: 720 wide at 9:16 is 1280 high, not 1278.
  const ratio = o.aspect ? o.aspect.split(":").map(Number) : [size.w, size.h];
  const out = o.width ? { w: even(o.width), h: even((o.width * ratio[1]) / ratio[0]) } : size;
  const dir = mkdtempSync(join(tmpdir(), "harfiyen-"));
  const preview = o.previewAt !== undefined;
  const isJpeg = /\.jpe?g$/i.test(extname(o.output));
  const previewExt = isJpeg ? ".jpg" : ".png";
  const part = preview ? `${o.output}.part${previewExt}` : `${o.output}.part`;
  let ok = false;
  try {
    const ass = join(dir, "captions.ass");
    const fonts = join(dir, "fonts");
    if (!o.hidden) {
      const font = resolveFont(o.captions.font, o.fontFile, o.captions.bold);
      mkdirSync(fonts);
      prepareFontsDir(fonts, o.fontFile);
      const captionLang =
        o.lang ??
        o.captions.lang ??
        (o.language === "translation" || o.language === "both" ? t.translation!.lang : transcriptLang(t.lang, t.detectedLang));
      const style: CaptionOptions = {
        ...o.captions,
        lang: captionLang,
        font: font.family,
        bold: font.bold,
        uppercase: o.captions.uppercase ?? (font.caps && hasDottedI(captionLang)),
      };
      // The loud words are picked in file time, then carried through the jump cut as a flag.
      let marked: CaptionWord[] = words;
      if (o.emphasis && !followed && loudness) {
        const loud = loudWords(words, loudness);
        marked = words.map((x) => (loud.has(x) ? { ...x, loud: true as const } : x));
      }
      const secTrack = secondaryWords
        ? {
            words: censorWords(wordsThrough(secondaryWords, span, cuts), o.censor ?? "stars", false) as CaptionWord[],
            lang: transcriptLang(t.lang, t.detectedLang),
          }
        : undefined;
      writeFileSync(
        ass,
        toAss(
          censorWords(wordsThrough(marked, span, cuts), o.censor ?? "stars", false) as CaptionWord[],
          o.speakerNames === false ? undefined : t.speakers?.names,
          out.w,
          out.h,
          style,
          secTrack,
        ),
      );
    }
    const mix = !preview && dub ? { index: info.hasVideo ? 1 : 2, original: Math.min(0.5, Math.max(0, o.original ?? 0)) } : undefined;
    const rawFilter = graph(parts, info.hasVideo, g, out, o, ass, fonts, mix, bleeps);
    const filter = preview ? `${rawFilter};[ac]anullsink` : rawFilter;
    const script = join(dir, "graph.txt");
    // A jump cut is a filter per part: long graphs go in a file, not on the command line.
    const filterArgs = filter.length > 20_000 ? (writeFileSync(script, filter), ["-filter_complex_script", script]) : ["-filter_complex", filter];
    const args = ["-i", t.source!];
    // A sound file gets a plain dark picture.
    if (!info.hasVideo) args.push("-f", "lavfi", "-i", `color=c=0x101418:s=${out.w}x${out.h}:r=30:d=${length.toFixed(3)}`);
    if (!preview && dub) args.push("-i", dubWavPath(t.id));
    mkdirSync(dirname(o.output), { recursive: true });
    if (preview) {
      const at = Math.min(Math.max(0, o.previewAt!), Math.max(0, length - 0.05));
      args.push(
        ...filterArgs,
        "-map", "[v]",
        "-ss", at.toFixed(3),
        "-frames:v", "1",
        "-an",
        "-f", "image2",
        "-vcodec", isJpeg ? "mjpeg" : "png",
        part,
      );
      await ffmpeg(args);
    } else {
      args.push(...filterArgs, "-map", "[v]", "-map", mix ? "[am]" : "[ac]");
      args.push(...(o.codec === "hevc" ? ["-c:v", "libx265", "-tag:v", "hvc1"] : ["-c:v", "libx264"]));
      args.push("-crf", String(o.crf), "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", length.toFixed(3), "-f", "mp4");
      args.push(part);
      await ffmpeg(args, (s) => progress(Math.min(1, s / length), "video yazılıyor"));
    }
    ok = true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (ok) {
      try {
        renameSync(part, o.output);
      } catch (e) {
        rmSync(part, { force: true });
        throw e;
      }
    } else {
      rmSync(part, { force: true });
    }
  }
  progress(1);
  return { output: o.output, seconds: length, cuts: cuts.length, size: `${out.w}x${out.h}`, dubbed: !!dub, notes };
}
