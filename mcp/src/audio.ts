// Audio and video through ffmpeg: the web app decodes with WebCodecs, which Node does not have.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import ffmpegStatic from "ffmpeg-static";
import { path as ffprobeStatic } from "@ffprobe-installer/ffprobe";
import { CANCELLED, signal, throwIfCancelled } from "./jobs";

/** $FFMPEG / $FFPROBE if set, else the binary that comes with the package, else the one on PATH. */
const binary = (env: string | undefined, bundled: string | null | undefined, name: string) =>
  env || (bundled && existsSync(bundled) ? bundled : name);
const FFMPEG = binary(process.env.FFMPEG, ffmpegStatic, "ffmpeg");
const FFPROBE = binary(process.env.FFPROBE, ffprobeStatic, "ffprobe");

const MAX_STDERR = 16 * 1024;
const activeProcs = new Set<ChildProcess>();

function trackProcess<T extends ChildProcess>(p: T): T {
  activeProcs.add(p);
  const drop = () => activeProcs.delete(p);
  p.once("close", drop);
  p.once("error", drop);
  return p;
}

/** Force-kills any in-flight ffmpeg/ffprobe child processes (used on server shutdown). */
export function killActiveProcesses(): void {
  for (const p of activeProcs) {
    try {
      p.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
  activeProcs.clear();
}

function appendTail(prev: string, chunk: Buffer | string, limit = MAX_STDERR): string {
  const next = prev + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export interface MediaInfo {
  duration: number;
  hasAudio: boolean;
  /** Channels of the first audio stream. */
  channels: number;
  hasVideo: boolean;
  /** The picture as it is shown: a phone video turned a quarter is already upright here. */
  width: number;
  height: number;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = trackProcess(spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }));
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = appendTail(err, d)));
    p.on("error", (e) => reject(new Error(`ffprobe çalıştırılamadı (${cmd}): ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`ffprobe hata verdi: ${err.trim().split("\n").slice(-3).join(" ")}`))));
  });
}

export async function probe(file: string): Promise<MediaInfo> {
  const json = JSON.parse(
    await run(FFPROBE, [
      "-v", "error",
      // Whole sections, not -show_entries: the ffprobe that ships with the package is older and has no stream_side_data section.
      "-show_format", "-show_streams",
      "-of", "json", file,
    ]),
  );
  type Stream = { codec_type: string; width?: number; height?: number; channels?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] };
  const streams: Stream[] = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  // ffmpeg and the app turn the picture upright; the sizes are of the upright picture.
  const turn = Math.abs(Number(video?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? video?.tags?.rotate ?? 0)) % 180 === 90;
  const [width, height] = turn ? [video?.height ?? 0, video?.width ?? 0] : [video?.width ?? 0, video?.height ?? 0];
  return {
    duration: Number(json.format?.duration) || 0,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    channels: streams.find((s) => s.codec_type === "audio")?.channels ?? 1,
    hasVideo: !!video,
    width,
    height,
  };
}

/** Mono float audio of start..end seconds at `rate` (16 kHz, what the speech models hear), a piece at a time. */
export async function* pcmChunks(file: string, start = 0, end?: number, rate = 16000): AsyncGenerator<Float32Array> {
  throwIfCancelled();
  const args = ["-v", "error", "-nostdin"];
  if (start > 0) args.push("-ss", String(start));
  args.push("-i", file);
  if (end !== undefined) args.push("-t", String(Math.max(0, end - start)));
  // The app averages the channels (engine/downmix); ffmpeg's own mono mix adds them at 0.707 each, which is 1.41 times louder.
  const channels = (await probe(file)).channels;
  throwIfCancelled();
  const mix = channels > 1 ? ["-af", `pan=mono|c0=${Array.from({ length: channels }, (_, i) => `${(1 / channels).toFixed(6)}*c${i}`).join("+")}`] : [];
  args.push("-vn", ...mix, "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1");
  const p = trackProcess(spawn(FFMPEG, args, { stdio: ["ignore", "pipe", "pipe"] }));
  const sig = signal();
  const onAbort = () => p.kill();
  sig?.addEventListener("abort", onAbort, { once: true });
  let err = "";
  p.stderr.on("data", (d) => (err = appendTail(err, d)));
  const exited = new Promise<number>((resolve, reject) => {
    p.on("error", (e) => reject(new Error(`ffmpeg çalıştırılamadı (${FFMPEG}): ${e.message}`)));
    p.on("close", (code) => resolve(code ?? 1));
  });
  // Prevent unhandled rejection if the consumer exits early via cancellation or break.
  exited.catch(() => {});
  // Pipe reads end anywhere: keep the bytes of a half sample for the next read.
  let rest = Buffer.alloc(0);
  try {
    for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
      throwIfCancelled();
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = buf.length - (buf.length % 4);
      rest = Buffer.from(buf.subarray(whole));
      if (whole) {
        const out = new Float32Array(whole / 4);
        for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
        yield out;
      }
    }
  } finally {
    sig?.removeEventListener("abort", onAbort);
    if (p.exitCode === null) p.kill();
  }
  throwIfCancelled();
  const code = await exited;
  if (code !== 0 && code !== null) throw new Error(`Ses çözülemedi: ${err.trim().split("\n").slice(-2).join(" ")}`);
}

/** Stereo float audio at `rate` Hz of start..end seconds, de-interleaved as [left, right] chunks. */
export async function* stereoPcmChunks(file: string, rate: number, start = 0, end?: number): AsyncGenerator<Float32Array[]> {
  throwIfCancelled();
  const args = ["-v", "error", "-nostdin"];
  if (start > 0) args.push("-ss", String(start));
  args.push("-i", file);
  if (end !== undefined) args.push("-t", String(Math.max(0, end - start)));
  args.push("-vn", "-ac", "2", "-ar", String(rate), "-f", "f32le", "pipe:1");
  const p = trackProcess(spawn(FFMPEG, args, { stdio: ["ignore", "pipe", "pipe"] }));
  const sig = signal();
  const onAbort = () => p.kill();
  sig?.addEventListener("abort", onAbort, { once: true });
  let err = "";
  p.stderr.on("data", (d) => (err = appendTail(err, d)));
  const exited = new Promise<number>((resolve, reject) => {
    p.on("error", (e) => reject(new Error(`ffmpeg çalıştırılamadı (${FFMPEG}): ${e.message}`)));
    p.on("close", (code) => resolve(code ?? 1));
  });
  // Prevent unhandled rejection if the consumer exits early via cancellation or break.
  exited.catch(() => {});
  // Stereo f32le is 8 bytes per frame: keep trailing bytes across pipe reads.
  let rest = Buffer.alloc(0);
  try {
    for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
      throwIfCancelled();
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = buf.length - (buf.length % 8);
      rest = Buffer.from(buf.subarray(whole));
      if (whole) {
        const frames = whole / 8;
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          left[i] = buf.readFloatLE(i * 8);
          right[i] = buf.readFloatLE(i * 8 + 4);
        }
        yield [left, right];
      }
    }
  } finally {
    sig?.removeEventListener("abort", onAbort);
    if (p.exitCode === null) p.kill();
  }
  throwIfCancelled();
  const code = await exited;
  if (code !== 0 && code !== null) throw new Error(`Ses çözülemedi: ${err.trim().split("\n").slice(-2).join(" ")}`);
}

/** Whether the configured ffmpeg binary executes cleanly. */
export function ffmpegOk(): Promise<boolean> {
  return new Promise((resolve) => {
    const p = trackProcess(spawn(FFMPEG, ["-version"], { stdio: "ignore" }));
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Detects static black bars (pillarbox / letterbox, e.g. YouTube Official Audio videos) with ffmpeg `cropdetect`.
 * Returns a normalized `{ x, y, w, h }` crop box when meaningful bars are found, or null otherwise.
 */
export async function detectCrop(
  file: string,
  duration: number,
  width: number,
  height: number,
): Promise<{ x: number; y: number; w: number; h: number } | null> {
  throwIfCancelled();
  if (!width || !height) return null;
  const seek = duration > 4 ? Math.min(duration * 0.25, Math.max(0, duration - 2)) : 0;
  const args = [
    "-v",
    "info",
    "-nostdin",
    ...(seek > 0 ? ["-ss", seek.toFixed(2)] : []),
    "-i",
    file,
    "-an",
    "-frames:v",
    "15",
    "-vf",
    "cropdetect=24:2:0",
    "-f",
    "null",
    "-",
  ];
  const stderr = await new Promise<string>((resolve) => {
    const p = trackProcess(spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "pipe"] }));
    const sig = signal();
    const onAbort = () => p.kill();
    sig?.addEventListener("abort", onAbort, { once: true });
    let err = "";
    p.stderr.on("data", (d) => (err = appendTail(err, d, 64 * 1024)));
    p.on("error", () => {
      sig?.removeEventListener("abort", onAbort);
      resolve("");
    });
    p.on("close", () => {
      sig?.removeEventListener("abort", onAbort);
      resolve(err);
    });
  });
  throwIfCancelled();
  const counts = new Map<string, { w: number; h: number; x: number; y: number; n: number }>();
  for (const m of stderr.matchAll(/\bcrop=(\d+):(\d+):(\d+):(\d+)\b/g)) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const x = Number(m[3]);
    const y = Number(m[4]);
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > width || y + h > height) continue;
    const key = `${w}:${h}:${x}:${y}`;
    const prev = counts.get(key);
    counts.set(key, prev ? { ...prev, n: prev.n + 1 } : { w, h, x, y, n: 1 });
  }
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  if (!best) return null;
  const nw = best.w / width;
  const nh = best.h / height;
  if ((nw > 0.96 && nh > 0.96) || nw < 0.2 || nh < 0.2) return null;
  return { x: best.x / width, y: best.y / height, w: nw, h: nh };
}

/** ffmpeg with `-progress`: calls onProgress with the seconds of output written so far. */
export function ffmpeg(args: string[], onProgress?: (seconds: number) => void): Promise<void> {
  throwIfCancelled();
  return new Promise((resolve, reject) => {
    const p = trackProcess(
      spawn(FFMPEG, ["-v", "error", "-nostdin", "-y", "-progress", "pipe:1", "-nostats", ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const sig = signal();
    const onAbort = () => p.kill();
    sig?.addEventListener("abort", onAbort, { once: true });
    let err = "";
    p.stderr.on("data", (d) => (err = appendTail(err, d)));
    createInterface({ input: p.stdout }).on("line", (line) => {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m) {
        try {
          onProgress?.(Number(m[1]) / 1e6);
        } catch {
          p.kill();
        }
      }
    });
    p.on("error", (e) => {
      sig?.removeEventListener("abort", onAbort);
      reject(new Error(`ffmpeg çalıştırılamadı (${FFMPEG}): ${e.message}`));
    });
    p.on("close", (code) => {
      sig?.removeEventListener("abort", onAbort);
      if (sig?.aborted) reject(new Error(CANCELLED));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg hata verdi: ${err.trim().split("\n").slice(-4).join(" ")}`));
    });
  });
}

/**
 * The picture of start..end seconds, `fps` times a second, scaled to `width`×`height` RGBA, one Uint8Array per
 * picture: the i-th is the picture at start + i / fps. ffmpeg turns a phone video upright, as probe() reports it.
 */
export async function* rgbaFrames(file: string, start: number, end: number, fps: number, width: number, height: number): AsyncGenerator<Uint8Array> {
  throwIfCancelled();
  const args = ["-v", "error", "-nostdin"];
  if (start > 0) args.push("-ss", String(start));
  args.push("-i", file, "-t", String(Math.max(0, end - start)));
  args.push("-an", "-vf", `fps=${fps},scale=${width}:${height}:flags=area`, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1");
  const p = trackProcess(spawn(FFMPEG, args, { stdio: ["ignore", "pipe", "pipe"] }));
  const sig = signal();
  const onAbort = () => p.kill();
  sig?.addEventListener("abort", onAbort, { once: true });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const exited = new Promise<number>((resolve, reject) => {
    p.on("error", (e) => reject(new Error(`ffmpeg çalıştırılamadı (${FFMPEG}): ${e.message}`)));
    p.on("close", (code) => resolve(code ?? 1));
  });
  const size = width * height * 4;
  let buf: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
      throwIfCancelled();
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= size) {
        yield new Uint8Array(buf.subarray(0, size));
        buf = buf.subarray(size);
      }
    }
  } finally {
    sig?.removeEventListener("abort", onAbort);
    if (p.exitCode === null) p.kill();
  }
  throwIfCancelled();
  const code = await exited;
  if (code !== 0 && code !== null) throw new Error(`Görüntü çözülemedi: ${err.trim().split("\n").slice(-2).join(" ")}`);
}
