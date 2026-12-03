// Draws a video picture with its caption on top. The same code renders the
// on-screen player (HTMLVideoElement -> <canvas>) and the burn-in encoder
// (VideoFrame -> OffscreenCanvas), so the preview is pixel-identical to the
// exported video. Public facade; implementation lives under src/render/compositor/.

import { CanvasCompositor } from "./compositor/canvas2d";
import { getDevice, GpuCompositor, hasGpu } from "./compositor/gpu";
import type { AnyCanvas, Compositor, PhotoFrame, Picture } from "./compositor/types";

export { hasGpu, type Compositor, type PhotoFrame, type Picture };

export async function createCompositor(canvas: AnyCanvas): Promise<Compositor> {
  try {
    return new GpuCompositor(await getDevice(), canvas);
  } catch (e) {
    console.warn("[harfiyen] WebGPU unavailable, using 2D canvas", e);
    return new CanvasCompositor(canvas);
  }
}
