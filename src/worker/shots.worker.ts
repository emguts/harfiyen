/// <reference lib="webworker" />
// Shot changes (cuts) in a video: every frame decoded small and grey, each compared with the one
// before (src/lib/shots.ts decides which differences are cuts). Only the picture is decoded, at a
// tiny size, so it reads many times faster than real time.

import { CanvasSink } from "mediabunny";
import { openInput } from "../lib/mediaFormats";
import { CutDetector, frameDiff, grey } from "../lib/shots";

declare const self: DedicatedWorkerGlobalScope;

export type ToShots = { type: "read"; id: number; file: File } | { type: "stop" };

/** `cuts` so far (seconds, in order) and how far the reading is (0–1); `done` at the end. */
export type FromShots = { id: number; cuts: number[]; progress: number; done: boolean } | { id: number; error: true };

const W = 48;
const H = 27;
const POST_EVERY = 250;
/** Yield briefly every N decoded frames so manual shot scanning does not starve playback or UI on modest GPUs. */
const YIELD_EVERY = 24;

let current = 0;
let queue: Promise<void> = Promise.resolve();

async function read(id: number, file: File) {
  if (id !== current) return;
  const input = openInput(file);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (id !== current) return;
    if (!track || !(await track.canDecode())) throw new Error("no video");
    const duration = (await input.computeDuration()) || 1;
    const sink = new CanvasSink(track, { width: W, height: H, fit: "fill", poolSize: 2 });
    const det = new CutDetector();
    const cuts: number[] = [];
    let bufA = new Uint8Array(W * H);
    let bufB = new Uint8Array(W * H);
    let hasPrev = false;
    let frames = 0;
    let last = performance.now();
    for await (const { canvas, timestamp } of sink.canvases()) {
      if (id !== current) return;
      const g = (canvas as OffscreenCanvas).getContext("2d", { willReadFrequently: true })!;
      const now = grey(g.getImageData(0, 0, W, H).data, bufA);
      if (hasPrev && det.push(timestamp, frameDiff(bufB, now))) cuts.push(timestamp);
      const tmp = bufB;
      bufB = bufA;
      bufA = tmp;
      hasPrev = true;
      if (performance.now() - last > POST_EVERY) {
        last = performance.now();
        self.postMessage({ id, cuts: cuts.slice(), progress: Math.min(1, timestamp / duration), done: false } satisfies FromShots);
      }
      if (++frames % YIELD_EVERY === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    if (id === current) self.postMessage({ id, cuts, progress: 1, done: true } satisfies FromShots);
  } catch {
    if (id === current) self.postMessage({ id, error: true } satisfies FromShots);
  } finally {
    input.dispose?.();
  }
}

self.onmessage = (e: MessageEvent<ToShots>) => {
  const m = e.data;
  if (m.type === "stop") {
    current = 0;
    return;
  }
  current = m.id;
  queue = queue.then(() => read(m.id, m.file));
};
