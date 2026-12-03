import type { CaptionImage } from "../../captions/renderer";
import type { Placement } from "../../lib/crop";
import type { AuraFrame } from "../aura";
import type { LogoLayer } from "../logoLayer";
import type { PhotoLayout } from "../photoLayout";

/** The user's photo or background video (lib/photo.ts) over the whole frame, cut to its shape. */
export interface PhotoFrame {
  kind: "photo";
  image: ImageBitmap;
  video?: HTMLVideoElement | VideoFrame | null;
  /** A still photo framed on a ground (photoLayout.ts) instead of covering the frame; a video still covers it. */
  layout?: PhotoLayout | null;
}

export type Picture = VideoFrame | HTMLVideoElement | AuraFrame | PhotoFrame | null;
export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export interface Compositor {
  readonly kind: "webgpu" | "2d";
  readonly canvas: AnyCanvas;
  /** Set the output size (the picture is stretched to it). */
  resize(width: number, height: number): void;
  /** Where video pictures go on the frame; null fills the frame with all of the picture. */
  setPlacement(placement: Placement | null): void;
  /** The logo drawn on every frame from now on; null for none. */
  setLogo(logo: LogoLayer | null): void;
  /** Blur the whole video picture or photo, under the logo and the caption (the kinetic stage's "blur" backdrop). */
  setBlur(on: boolean): void;
  /** Draw a picture (black when null) and an optional caption. */
  render(picture: Picture, caption: CaptionImage | null): void;
  destroy(): void;
}

export const isAura = (p: Picture): p is AuraFrame => !!p && "kind" in p && p.kind === "aura";
export const isPhoto = (p: Picture): p is PhotoFrame => !!p && "kind" in p && p.kind === "photo";

/** Video elements can only be sampled once they have a current frame (and a picture at all). */
export const pictureReady = (p: Picture): p is VideoFrame | HTMLVideoElement =>
  !!p && !isAura(p) && !isPhoto(p) && (!("readyState" in p) || (p.readyState >= 2 && p.videoWidth > 0));
