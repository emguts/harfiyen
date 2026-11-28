import { speakerColor } from "../lib/speakers";
import { captionStack, type CaptionFont } from "./fonts";
import type { CaptionSettings } from "./style";

/** Readable text on top of an accent colour. */
export function contrastText(hex: string): string {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  let r = 0;
  let g = 0;
  let b = 0;
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16) || 0;
    g = parseInt(clean[1] + clean[1], 16) || 0;
    b = parseInt(clean[2] + clean[2], 16) || 0;
  } else {
    const n = parseInt(clean.slice(0, 6), 16);
    if (!Number.isNaN(n)) {
      r = (n >> 16) & 255;
      g = (n >> 8) & 255;
      b = n & 255;
    }
  }
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return l > 150 ? "#111111" : "#ffffff";
}

/** The speaker's name above a caption, laid out (caption pixels). */
export interface TagLayout {
  text: string;
  speaker: number;
  css: string;
  px: number;
  w: number;
  h: number;
  padX: number;
  dot: number;
  gap: number;
  stroke: number;
  /** On a pill of its own (box and glass looks); else bare, outlined or shadowed like the words. */
  pill: boolean;
  /** Room between it and the caption below. */
  space: number;
}

/**
 * Reusable scratch canvases for pixelated ("buzlama") censored words so high-frequency
 * redraws never allocate fresh OffscreenCanvases every frame.
 */
export class PixelScratch {
  private full: OffscreenCanvas | null = null;
  private small: OffscreenCanvas | null = null;

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    text: string,
    color: string,
    stroke: number,
    tx: number,
    ty: number,
    cy: number,
    w: number,
    lh: number,
    px: number,
  ) {
    const padX = stroke + px * 0.06;
    const x0 = Math.floor(tx - padX);
    const y0 = Math.floor(cy - lh / 2);
    const bw = Math.max(1, Math.ceil(w + padX * 2));
    const bh = Math.max(1, Math.ceil(lh));

    const full = (this.full ??= new OffscreenCanvas(bw, bh));
    if (full.width !== bw) full.width = bw;
    if (full.height !== bh) full.height = bh;
    const f = full.getContext("2d")!;
    f.clearRect(0, 0, bw, bh);
    f.font = ctx.font;
    if ("letterSpacing" in ctx) f.letterSpacing = ctx.letterSpacing;
    f.textBaseline = ctx.textBaseline;
    f.lineJoin = ctx.lineJoin;
    if (stroke) {
      f.strokeStyle = "rgba(0, 0, 0, 0.92)";
      f.lineWidth = stroke * 2;
      f.strokeText(text, tx - x0, ty - y0);
    }
    f.fillStyle = color;
    f.fillText(text, tx - x0, ty - y0);

    const cell = Math.max(2, Math.round(px * 0.15));
    const sw = Math.max(1, Math.round(bw / cell));
    const sh = Math.max(1, Math.round(bh / cell));
    const small = (this.small ??= new OffscreenCanvas(sw, sh));
    if (small.width !== sw) small.width = sw;
    if (small.height !== sh) small.height = sh;
    const sc = small.getContext("2d")!;
    sc.clearRect(0, 0, sw, sh);
    sc.imageSmoothingQuality = "high";
    sc.drawImage(full, 0, 0, sw, sh);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, x0, y0, bw, bh);
    ctx.imageSmoothingEnabled = true;
  }

  destroy() {
    if (this.full) {
      this.full.width = 0;
      this.full.height = 0;
      this.full = null;
    }
    if (this.small) {
      this.small.width = 0;
      this.small.height = 0;
      this.small = null;
    }
  }
}

/** A bar over the word's place: from `tx` on, `w` wide, centred on `cy`. */
export function censorWord(ctx: OffscreenCanvasRenderingContext2D, tx: number, cy: number, w: number, lh: number, px: number) {
  const padX = px * 0.08;
  const h = lh * 0.78;
  ctx.beginPath();
  ctx.roundRect(tx - padX, cy - h / 2, w + padX * 2, h, h * 0.3);
  ctx.fillStyle = "#0b0f14";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
  ctx.lineWidth = Math.max(1, px * 0.03);
  ctx.stroke();
}

/** The speaker's name at about half the caption's size, with a dot in their colour. */
export function layoutSpeakerTag(
  ctx: OffscreenCanvasRenderingContext2D,
  s: CaptionSettings,
  W: number,
  lang: string,
  speakerName: string,
  speaker: number,
  px: number,
  font: CaptionFont,
  upper: boolean,
): TagLayout {
  const tp = Math.max(9, Math.round(px * 0.48));
  const css = `${font.weight} ${tp}px ${captionStack(font.id)}`;
  const pill = s.background === "box" || s.background === "glass";
  const stroke = s.background === "outline" ? Math.max(1.5, tp * 0.12) : 0;
  const padX = pill ? tp * 0.6 : stroke + tp * 0.3;
  const padY = pill ? tp * 0.3 : stroke + tp * 0.15;
  const dot = Math.round(tp * 0.55);
  const gap = tp * 0.45;
  ctx.font = css;
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  let text = speakerName;
  if (upper) text = text.toLocaleUpperCase(lang);
  const max = W * 0.86 - padX * 2 - dot - gap;
  if (ctx.measureText(text).width > max) {
    while (text.length > 1 && ctx.measureText(`${text}…`).width > max) text = text.slice(0, -1);
    text = `${text.trimEnd()}…`;
  }
  return {
    text,
    speaker,
    css,
    px: tp,
    w: Math.ceil(padX * 2 + dot + gap + ctx.measureText(text).width),
    h: Math.ceil(tp * 1.2 + padY * 2),
    padX,
    dot,
    gap,
    stroke,
    pill,
    space: Math.round(px * (pill ? 0.16 : 0.06)),
  };
}

/** The name drawn at 0, 0 in the caption's own look: its box or glass, its outline or shadow. */
export function drawSpeakerTag(ctx: OffscreenCanvasRenderingContext2D, s: CaptionSettings, L: TagLayout) {
  ctx.save();
  ctx.font = L.css;
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  if (L.pill) {
    ctx.fillStyle = s.background === "box" ? "rgba(10, 16, 22, 0.72)" : "rgba(10, 16, 22, 0.42)";
    ctx.beginPath();
    ctx.roundRect(0, 0, L.w, L.h, L.h * (s.background === "box" ? 0.3 : 0.5));
    ctx.fill();
  }
  if (s.background === "shadow") {
    ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
    ctx.shadowBlur = L.px * 0.3;
    ctx.shadowOffsetY = L.px * 0.05;
  } else if (s.background === "glass") {
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = L.px * 0.12;
    ctx.shadowOffsetY = L.px * 0.03;
  }
  const cy = L.h / 2;
  const r = L.dot / 2;
  ctx.beginPath();
  ctx.arc(L.padX + r, cy, r, 0, Math.PI * 2);
  if (L.stroke) {
    ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
    ctx.lineWidth = L.stroke * 2;
    ctx.stroke();
  }
  ctx.fillStyle = speakerColor(L.speaker);
  ctx.fill();
  const tx = L.padX + L.dot + L.gap;
  const ty = cy + ctx.measureText("H").actualBoundingBoxAscent / 2;
  if (L.stroke) {
    ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
    ctx.lineWidth = L.stroke * 2;
    ctx.strokeText(L.text, tx, ty);
  }
  ctx.globalAlpha = 0.92;
  ctx.fillStyle = s.textColor;
  ctx.fillText(L.text, tx, ty);
  ctx.restore();
}
