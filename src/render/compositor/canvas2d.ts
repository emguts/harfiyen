import type { CaptionImage } from "../../captions/renderer";
import type { Placement, Rect } from "../../lib/crop";
import { logoRect, type LogoLayer } from "../logoLayer";
import { drawCover, drawFramedPhoto } from "../photoLayout";
import { drawAura2D } from "./aura2d";
import { type AnyCanvas, type Compositor, isAura, isPhoto, type PhotoFrame, type Picture, pictureReady } from "./types";

/** Fallback for browsers without WebGPU, for the player and the export alike. */
export class CanvasCompositor implements Compositor {
  readonly kind = "2d" as const;
  private g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  private placement: Placement | null = null;
  private logo: LogoLayer | null = null;
  private blur = false;
  private destroyed = false;

  constructor(readonly canvas: AnyCanvas) {
    this.g = canvas.getContext("2d") as CanvasRenderingContext2D;
  }

  resize(width: number, height: number) {
    if (this.destroyed) return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  setPlacement(placement: Placement | null) {
    this.placement = placement;
  }

  setLogo(logo: LogoLayer | null) {
    this.logo = logo;
  }

  setBlur(on: boolean) {
    this.blur = on;
  }

  /** The photo or background video over the whole canvas, or the picture as placed. */
  private drawGround(picture: PhotoFrame | VideoFrame | HTMLVideoElement) {
    if (isPhoto(picture)) {
      if (picture.layout) return drawFramedPhoto(this.g, picture.image, this.canvas.width, this.canvas.height, picture.layout);
      const src = picture.video && pictureReady(picture.video) ? picture.video : picture.image;
      drawCover(this.g, src, this.canvas.width, this.canvas.height);
    } else this.drawPicture(picture);
  }

  /** The picture laid out on the canvas: its backdrop, then its placement. */
  private drawPicture(picture: VideoFrame | HTMLVideoElement) {
    const g = this.g;
    const { width: W, height: H } = this.canvas;
    const p = this.placement;
    if (!p) return g.drawImage(picture, 0, 0, W, H);
    const pw = "videoWidth" in picture ? picture.videoWidth : picture.displayWidth;
    const ph = "videoHeight" in picture ? picture.videoHeight : picture.displayHeight;
    const draw = (s: Rect, d: Rect) => g.drawImage(picture, s.x * pw, s.y * ph, s.w * pw, s.h * ph, d.x * W, d.y * H, d.w * W, d.h * H);
    if (p.backdrop === "blur" && "filter" in g) {
      g.filter = `blur(${Math.round(Math.min(W, H) * 0.04)}px) brightness(0.7)`;
      draw(p.cover, { x: 0, y: 0, w: 1, h: 1 });
      g.filter = "none";
    }
    draw(p.src, p.dst);
  }

  render(picture: Picture, c: CaptionImage | null) {
    if (this.destroyed || this.canvas.width <= 0 || this.canvas.height <= 0) return;
    const { width: W, height: H } = this.canvas;
    this.g.fillStyle = "#000";
    this.g.fillRect(0, 0, W, H);
    if (isAura(picture)) drawAura2D(this.g, W, H, picture);
    else if (isPhoto(picture) || pictureReady(picture)) {
      this.drawGround(picture);
      if (this.blur && "filter" in this.g) {
        this.g.filter = `blur(${Math.round(Math.min(W, H) * 0.04)}px) brightness(0.7)`;
        this.g.drawImage(this.canvas, 0, 0);
        this.g.filter = "none";
      }
    }
    if (this.logo) {
      const l = this.logo;
      const r = logoRect(W, H, l.image, l.corner, l.size);
      this.g.globalAlpha = l.opacity;
      this.g.drawImage(l.image, r.x, r.y, r.w, r.h);
      this.g.globalAlpha = 1;
    }
    if (c) {
      const sx = W / c.frameW;
      const sy = H / c.frameH;
      const w = c.w * c.scale * sx;
      const h = c.h * c.scale * sy;
      const x = (c.x + c.w / 2) * sx - w / 2;
      const y = (c.y + c.h / 2) * sy - h / 2;
      if (c.panel) {
        const ix = c.panel.insetX * c.scale * sx;
        const top = c.panel.insetTop * c.scale * sy;
        const bottom = c.panel.insetBottom * c.scale * sy;
        this.drawGlass(picture, x + ix, y + top, w - ix * 2, h - top - bottom, c.panel.radius * c.scale * Math.min(sx, sy));
      }
      this.g.drawImage(c.source, x, y, w, h);
    }
  }

  /** Glass without WebGPU: the picture blurred by the canvas filter where there is one, darker. */
  private drawGlass(picture: Picture, x: number, y: number, w: number, h: number, radius: number) {
    const g = this.g;
    const { width: W, height: H } = this.canvas;
    g.save();
    g.beginPath();
    g.roundRect(x, y, w, h, Math.min(radius, w / 2, h / 2));
    g.clip();
    const ground = isPhoto(picture) || pictureReady(picture) ? picture : null;
    const blurs = "filter" in g && !!ground;
    if (blurs) {
      g.filter = `blur(${Math.round(Math.min(W, H) * 0.03)}px)`;
      this.drawGround(ground);
      g.filter = "none";
    }
    g.fillStyle = blurs ? "rgba(0, 0, 0, 0.3)" : "rgba(10, 16, 22, 0.6)";
    g.fillRect(x, y, w, h);
    g.restore();
  }

  destroy() {
    this.destroyed = true;
    this.logo = null;
    this.placement = null;
  }
}
