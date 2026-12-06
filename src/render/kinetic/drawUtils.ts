import { captionStack, fontById, type FontId } from "../../captions/fonts";
import type { Cue } from "../../lib/cues";
import { hasDottedI } from "../../lib/lang";
import { speakerColor } from "../../lib/speakers";
import type { KineticPalette } from "./types";

/** Clean system sans-serif stack for phone/app UI chrome (clocks, timestamps, receipts) so serif caption fonts never leak into OS chrome. */
export const UI_FONT_STACK = `-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Inter", system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`;

export const easeOutCubic = (x: number) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);

export const easeInOutCubic = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};

export const easeOutBack = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return 1 + 2.1 * Math.pow(t - 1, 3) + 1.1 * Math.pow(t - 1, 2);
};

export const easeOutExpo = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));

export const easeInCubic = (x: number) => Math.pow(Math.max(0, Math.min(1, x)), 3);

export const upperWord = (text: string, lang: string) =>
  hasDottedI(lang) ? text.toLocaleUpperCase(lang) : text.toUpperCase();

function parseHex(hex: string): [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) || 0;
    const g = parseInt(clean[1] + clean[1], 16) || 0;
    const b = parseInt(clean[2] + clean[2], 16) || 0;
    return [r, g, b];
  }
  const n = parseInt(clean.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** "#rrggbb" (or "#rgb") with an alpha, as rgba(). */
export function withAlpha(hex: string, a: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function contrastText(hex: string): string {
  const [r, g, b] = parseHex(hex);
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return l > 150 ? "#0c0e12" : "#ffffff";
}

/** Greedy line breaks: the word indices of each line, no line wider than maxW. */
export function wrapWords(widths: number[], space: number, maxW: number): number[][] {
  const lines: number[][] = [];
  let line: number[] = [];
  let lineW = 0;
  widths.forEach((w, i) => {
    if (line.length && lineW + space + w > maxW) {
      lines.push(line);
      line = [];
      lineW = 0;
    }
    lineW += (line.length ? space : 0) + w;
    line.push(i);
  });
  if (line.length) lines.push(line);
  return lines;
}

/**
 * Half the height of a box around an uppercase word, centred on the capital
 * height as captions are: the same for every word of a size, whatever its
 * letters, with room for the dots of İ Ö Ü Ğ and the tails of Ç Ş. `ctx`
 * must hold the font.
 */
export function capBoxHalf(ctx: OffscreenCanvasRenderingContext2D, capH: number, pad: number) {
  const above = ctx.measureText("İÖÜĞ").actualBoundingBoxAscent || capH;
  const below = ctx.measureText("ÇŞ").actualBoundingBoxDescent || 0;
  return Math.max(above - capH / 2, capH / 2 + below) + pad;
}

export function groupAt(gs: Cue[], t: number, hold = 0.45): number {
  let lo = 0;
  let hi = gs.length - 1;
  let i = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (gs[mid].start <= t) {
      i = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (i < 0) return -1;
  const until = Math.min(gs[i].end + hold, i + 1 < gs.length ? gs[i + 1].start : Infinity);
  return t < until ? i : -1;
}

/** outlineText's layer never grows past this (a word rushing past the camera is huge but brief). */
const OUTLINE_MAX = 4096;
/** Frames of using less than half the backing dimensions before shrinking back down. */
const SHRINK_AFTER = 60;

/**
 * Owned scratch layer for seamless `outlineText`. Replaces the unbounded module-level
 * OffscreenCanvas so GPU/RAM backing is bounded, shrinks after transient spikes, and is
 * freed immediately on `destroy()`.
 */
export class OutlineScratch {
  private canvas: OffscreenCanvas | null = null;
  private smallStreak = 0;

  /**
   * strokeText without the seams. Variable fonts (and composed letters such as
   * Ç, Ş, Ğ) are built from overlapping contours; strokeText draws every
   * contour, so the overlaps show as lines inside the letters. Here the stroke
   * is drawn twice as wide on a layer and the filled text is cut out of it,
   * leaving only the outer edge, as wide as ctx.lineWidth.
   */
  draw(ctx: OffscreenCanvasRenderingContext2D, text: string, x: number, y: number) {
    if (!text) return;
    const lw = ctx.lineWidth;
    const m = ctx.measureText(text);
    const left = x - m.actualBoundingBoxLeft - lw;
    const top = y - m.actualBoundingBoxAscent - lw;
    const right = x + m.actualBoundingBoxRight + lw;
    const bottom = y + m.actualBoundingBoxDescent + lw;
    const tr = ctx.getTransform();
    let sx = Math.hypot(tr.a, tr.b);
    let sy = Math.hypot(tr.c, tr.d);
    if (sx <= 1e-6 || sy <= 1e-6) return;
    const fit = Math.min(1, OUTLINE_MAX / Math.max(1, (right - left) * sx, (bottom - top) * sy));
    sx *= fit;
    sy *= fit;
    if (sx <= 1e-6 || sy <= 1e-6) return;
    const w = Math.ceil((right - left) * sx) + 2;
    const h = Math.ceil((bottom - top) * sy) + 2;
    if (w <= 2 || h <= 2) return;

    const layer = (this.canvas ??= new OffscreenCanvas(w, h));
    if (layer.width < w || layer.height < h) {
      layer.width = Math.max(layer.width, w);
      layer.height = Math.max(layer.height, h);
      this.smallStreak = 0;
    } else if (layer.width * layer.height > 512 * 512 && w < layer.width * 0.5 && h < layer.height * 0.5) {
      if (++this.smallStreak >= SHRINK_AFTER) {
        layer.width = w;
        layer.height = h;
        this.smallStreak = 0;
      }
    } else {
      this.smallStreak = 0;
    }

    const l = layer.getContext("2d");
    if (!l) return;
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.clearRect(0, 0, w, h);
    l.setTransform(sx, 0, 0, sy, 1 - left * sx, 1 - top * sy);
    l.font = ctx.font;
    l.textAlign = ctx.textAlign;
    l.textBaseline = ctx.textBaseline;
    l.lineJoin = ctx.lineJoin;
    l.strokeStyle = ctx.strokeStyle;
    l.lineWidth = lw * 2;
    l.strokeText(text, x, y);
    l.globalCompositeOperation = "destination-out";
    l.fillStyle = "#000";
    l.fillText(text, x, y);
    l.globalCompositeOperation = "source-over";
    ctx.drawImage(layer, 0, 0, w, h, left - 1 / sx, top - 1 / sy, w / sx, h / sy);
  }

  destroy() {
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
      this.canvas = null;
    }
    this.smallStreak = 0;
  }
}

export function drawStageBackground(
  ctx: OffscreenCanvasRenderingContext2D,
  W: number,
  H: number,
  pal: KineticPalette,
  t: number,
  energy: number,
) {
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  // Audio-reactive radial glow drifting slowly in the center.
  const gx = W * (0.5 + 0.14 * Math.sin(t * 0.35));
  const gy = H * (0.5 + 0.12 * Math.cos(t * 0.28));
  const r = Math.max(W, H) * (0.55 + 0.18 * energy);
  const grad = ctx.createRadialGradient(gx, gy, 0, gx, gy, r);
  grad.addColorStop(0, pal.bgGlow);
  grad.addColorStop(1, "transparent");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Subtle editorial frame lines.
  const inset = Math.round(Math.min(W, H) * 0.045);
  ctx.strokeStyle = pal.muted;
  ctx.lineWidth = Math.max(1, Math.round(Math.min(W, H) / 720));
  ctx.strokeRect(inset, inset, W - inset * 2, H - inset * 2);
}

export interface SpeakerTurn {
  start: number;
  end: number;
  speaker: number;
}

/**
 * The name of who speaks, small in the top left corner, the same in every style: the styles'
 * own layouts are left alone. It fades in as their turn starts and out after it.
 */
export function drawSpeakerBadge(
  ctx: OffscreenCanvasRenderingContext2D,
  W: number,
  H: number,
  turns: SpeakerTurn[],
  speakers: string[] | null,
  fontId: FontId,
  lang: string,
  pal: KineticPalette,
  t: number,
) {
  if (!turns.length || !speakers) return;
  let lo = 0;
  let hi = turns.length - 1;
  let i = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (turns[mid].start - 0.15 <= t) {
      i = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (i < 0) return;
  const turn = turns[i];
  const until = Math.min(turn.end + 0.6, turns[i + 1] ? turns[i + 1].start - 0.15 : Infinity);
  const alpha = Math.min(1, (t - (turn.start - 0.15)) / 0.2, (until - t) / 0.3);
  if (alpha <= 0) return;
  const font = fontById(fontId);
  const px = Math.max(10, Math.round(Math.min(W, H) * 0.03));
  const name = upperWord(speakers[turn.speaker], lang);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `${font.weight} ${px}px ${captionStack(font.id)}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.shadowColor = "transparent";
  ctx.filter = "none";
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const dot = Math.round(px * 0.55);
  const padX = px * 0.7;
  const gap = px * 0.5;
  const w = padX * 2 + dot + gap + ctx.measureText(name).width;
  const h = px * 1.9;
  const x = Math.round(W * 0.05);
  const y = Math.round(H * (H > W ? 0.07 : 0.06));
  ctx.fillStyle = withAlpha(pal.bg, 0.62);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, h / 2);
  ctx.fill();
  ctx.fillStyle = speakerColor(turn.speaker);
  ctx.beginPath();
  ctx.arc(x + padX + dot / 2, y + h / 2, dot / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = pal.text;
  ctx.fillText(name, x + padX + dot + gap, y + h / 2 + ctx.measureText("H").actualBoundingBoxAscent / 2);
  ctx.restore();
}
