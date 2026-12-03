import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Cue } from "../../../lib/cues";
import { capBoxHalf, contrastText, easeOutBack, groupAt, type OutlineScratch, upperWord } from "../drawUtils";
import type { KineticPalette } from "../types";

/**
 * "Darbe": full-screen rhythmic kinetic cuts with alternating inverted bars,
 * outline echoes, and beat-reactive scale slams.
 */
export function drawDarbeScene(
  ctx: OffscreenCanvasRenderingContext2D,
  groups: Cue[],
  W: number,
  H: number,
  pal: KineticPalette,
  fontId: FontId,
  lang: string,
  outline: OutlineScratch,
  t: number,
  energy: number,
  punch: number,
) {
  const gi = groupAt(groups, t, 0.35);
  if (gi < 0) return;
  const g = groups[gi];
  let active = 0;
  for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;

  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;
  const texts = g.words.map((w) => upperWord(w.text, lang));

  const basePx = Math.round(short * 0.15);
  const rows = texts.map((txt, i) => {
    ctx.font = css(basePx);
    const natW = Math.max(1, ctx.measureText(txt).width);
    const px = Math.min(basePx * 1.35, Math.max(short * 0.065, (basePx * (W * 0.78)) / natW));
    ctx.font = css(px);
    const w = ctx.measureText(txt).width;
    const capH = ctx.measureText("H").actualBoundingBoxAscent || px * 0.72;
    const rowH = Math.round(capH * 1.45);
    return { txt, i, px, w, capH, rowH };
  });

  const totalH = rows.reduce((a, r) => a + r.rowH, 0);
  let curY = (H - totalH) / 2;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "center";

  ctx.save();
  if (punch > 0.05) {
    const amp = short * 0.012 * punch;
    ctx.translate(Math.sin(t * 93) * amp, Math.cos(t * 71) * amp);
  }

  rows.forEach((r) => {
    const cy = curY + r.rowH / 2;
    curY += r.rowH;
    if (r.i > active) return;

    const wd = g.words[r.i];
    const dt = Math.max(0, t - wd.start);
    const p = Math.min(1, dt / 0.18);
    const spring = easeOutBack(p);
    const isCurrent = r.i === active;
    const scale = (1.42 - 0.42 * spring) * (isCurrent ? 1 + energy * 0.08 + punch * 0.1 : 1);
    const invertBand = isCurrent && (gi + r.i) % 2 === 1;

    ctx.save();
    ctx.translate(W / 2, cy);
    ctx.scale(scale, scale);
    ctx.font = css(r.px);
    const ty = r.capH / 2;

    if (invertBand) {
      const bandH = capBoxHalf(ctx, r.capH, r.px * 0.08) * 2;
      const bandW = Math.min(W * 0.88, r.w + r.px * 0.65);
      ctx.fillStyle = pal.accent;
      ctx.beginPath();
      ctx.roundRect(-bandW / 2, -bandH / 2, bandW, bandH, r.px * 0.14);
      ctx.fill();
      ctx.fillStyle = contrastText(pal.accent);
      ctx.fillText(r.txt, 0, ty);
    } else if (!isCurrent) {
      ctx.strokeStyle = pal.text;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = Math.max(2, r.px * 0.04);
      outline.draw(ctx, r.txt, 0, ty);
    } else {
      if (punch > 0.15) {
        const off = r.px * 0.06 * punch;
        ctx.save();
        ctx.globalAlpha = 0.75 * punch;
        ctx.fillStyle = pal.text;
        ctx.fillText(r.txt, -off, ty - off * 0.3);
        ctx.fillStyle = pal.muted;
        ctx.fillText(r.txt, off, ty + off * 0.3);
        ctx.restore();
      }
      ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
      ctx.shadowBlur = r.px * 0.25;
      ctx.fillStyle = pal.accent;
      ctx.fillText(r.txt, 0, ty);
    }
    ctx.restore();
  });
  ctx.restore();
}
