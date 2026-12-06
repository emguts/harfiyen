import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import type { Cue } from "../../../lib/cues";
import { easeOutCubic, type OutlineScratch, upperWord } from "../drawUtils";
import type { KineticPalette } from "../types";

/** Seconds a tunnel step takes to fly in, half of it before its first word. */
const TUNEL_ARRIVE = 0.4;

/**
 * "Tünel": zoom-through, kept calm. Each step (a word, or two quick ones)
 * drifts in out of focus from the distance, sharpens as it lands and holds
 * while it is said, then grows past the camera only a little, blurring and
 * fading, as the next arrives.
 */
export function drawTunelScene(
  ctx: OffscreenCanvasRenderingContext2D,
  gs: Cue[],
  W: number,
  H: number,
  pal: KineticPalette,
  fontId: FontId,
  lang: string,
  loud: Set<Word>,
  outline: OutlineScratch,
  t: number,
  energy: number,
  preview = false,
) {
  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;

  ctx.save();
  ctx.strokeStyle = pal.muted;
  ctx.lineWidth = Math.max(1, short / 540);
  for (let n = 0; n < 7; n++) {
    const z = (((n / 7 + t * 0.12) % 1) + 1) % 1;
    const s = 0.06 / (1.02 - z);
    ctx.globalAlpha = Math.min(1, z * 3) * (1 - z) * (0.45 + 0.35 * energy);
    const rw = W * s * 0.9;
    const rh = H * s * 0.9;
    ctx.beginPath();
    ctx.roundRect(W / 2 - rw / 2, H / 2 - rh / 2, rw, rh, short * s * 0.06);
    ctx.stroke();
  }
  ctx.restore();

  let ai = -1;
  for (let lo = 0, hi = gs.length - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (gs[mid].start - TUNEL_ARRIVE / 2 <= t) {
      ai = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }

  const basePx = Math.round(short * 0.15);
  const blurMax = short * 0.018;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.lineJoin = "round";

  for (let i = ai; i >= Math.max(0, ai - 2); i--) {
    const g = gs[i];
    const next = gs[i + 1];
    const leaveAt = Math.max(g.start + 0.15, next ? Math.min(next.start, g.end + 0.7) : g.end + 0.7);
    const ap = (t - (g.start - TUNEL_ARRIVE / 2)) / TUNEL_ARRIVE;
    const lp = (t - leaveAt) / 0.45;
    if (ap <= 0 || lp >= 1) continue;

    let scale = 1;
    let alpha = 1;
    let blur = 0;
    if (lp > 0) {
      scale = 1 + 1.5 * lp * lp;
      alpha = 0.85 * (1 - lp) * (1 - lp);
      blur = blurMax * lp;
    } else if (ap < 1) {
      scale = 0.35 + 0.65 * easeOutCubic(ap);
      alpha = ap * ap;
      blur = blurMax * (1 - ap) * (1 - ap);
    }
    const landed = lp <= 0 && ap >= 1;

    const texts = g.words.map((w) => upperWord(w.text, lang));
    const line = texts.join(" ");
    ctx.font = css(basePx);
    const px = Math.min(basePx, (basePx * W * 0.8) / Math.max(1, ctx.measureText(line).width));
    ctx.font = css(px);
    const lineW = ctx.measureText(line).width;
    const space = ctx.measureText(" ").width;
    const capH = ctx.measureText("H").actualBoundingBoxAscent || px * 0.72;
    const ty = capH / 2;
    const x0 = -lineW / 2;

    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate(0.02 * Math.sin(t * 0.4));
    ctx.scale(scale, scale);
    if (!preview && blur > 0.3) ctx.filter = `blur(${blur.toFixed(1)}px)`;

    if (landed) {
      ctx.strokeStyle = pal.text;
      ctx.lineWidth = Math.max(1, px * 0.016);
      for (let n = 1; n <= 3; n++) {
        const es = 1 + n * 0.06 * (0.5 + energy);
        ctx.save();
        ctx.globalAlpha = Math.min(0.22, (0.1 / n) * (0.6 + energy));
        ctx.scale(es, es);
        outline.draw(ctx, line, x0, ty);
        ctx.restore();
      }
    }

    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = px * 0.2;
    let spoken = -1;
    for (let wi = 0; wi < g.words.length && g.words[wi].start <= t; wi++) spoken = wi;
    const lit = g.words.length > 1 && lp <= 0 ? spoken : -1;
    let x = x0;
    texts.forEach((tx, wi) => {
      const wd = g.words[wi];
      ctx.save();
      if (wi > spoken) ctx.globalAlpha *= 0.4;
      ctx.fillStyle = wi === lit || loud.has(wd) ? pal.accent : pal.text;
      ctx.fillText(tx, x, ty);
      ctx.restore();
      x += ctx.measureText(tx).width + space;
    });
    ctx.restore();
  }
}
