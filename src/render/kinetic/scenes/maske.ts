import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import type { Cue } from "../../../lib/cues";
import { easeInCubic, easeOutCubic, easeOutExpo, groupAt, upperWord, wrapWords } from "../drawUtils";
import type { KineticPalette } from "../types";

/**
 * "Maske": editorial mask reveal. The group is laid out once (so lines never
 * reflow), then each word's letters rise one after another from behind an
 * invisible line as it is spoken; a bar under the spoken word fills with its
 * duration. Before the next group the letters leave upwards the same way.
 */
export function drawMaskeScene(
  ctx: OffscreenCanvasRenderingContext2D,
  groups: Cue[],
  W: number,
  H: number,
  pal: KineticPalette,
  fontId: FontId,
  lang: string,
  loud: Set<Word>,
  t: number,
  punch: number,
) {
  const gi = groupAt(groups, t, 0.5);
  if (gi < 0) return;
  const g = groups[gi];
  if (!g.words.length) return;
  let active = 0;
  for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;

  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;
  const texts = g.words.map((w) => upperWord(w.text, lang));

  const maxW = W * 0.8;
  let px = Math.max(16, Math.round(short * 0.12));
  ctx.font = css(px);
  const longest = Math.max(0, ...texts.map((tx) => ctx.measureText(tx).width));
  if (longest > maxW) {
    px = Math.max(8, Math.floor((px * maxW) / longest));
    ctx.font = css(px);
  }
  const widths = texts.map((tx) => ctx.measureText(tx).width);
  const space = px * 0.28;
  const lines = wrapWords(widths, space, maxW);

  const capH = ctx.measureText("H").actualBoundingBoxAscent || px * 0.72;
  const lineH = px * 1.14;
  const top = (H - lines.length * lineH) / 2;

  const next = groups[gi + 1];
  const until = Math.min(g.end + 0.5, next ? next.start : Infinity);
  const exitDur = Math.max(0.12, Math.min(0.3, until - g.end));
  const exitStart = until - exitDur;

  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  lines.forEach((ln, li) => {
    const base = top + li * lineH + (lineH + capH) / 2;
    const total = ln.reduce((a, i, n) => a + widths[i] + (n ? space : 0), 0);
    let x = (W - total) / 2;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, base - lineH * 0.95, W, lineH * 1.2);
    ctx.clip();
    for (const wi of ln) {
      const wx = x;
      x += widths[wi] + space;
      if (wi > active) continue;
      const wd = g.words[wi];
      const chars = [...texts[wi]];
      const charCount = Math.max(1, chars.length);
      const isLoud = loud.has(wd);
      ctx.font = css(px);
      ctx.fillStyle = isLoud ? pal.accent : pal.text;
      const leaveAt = (ci: number) => exitStart + exitDur * 0.45 * ((wi + ci / charCount) / g.words.length);
      chars.forEach((ch, ci) => {
        const enter = easeOutExpo((t - wd.start + 0.04 - ci * 0.024) / 0.42);
        const leave = easeInCubic((t - leaveAt(ci)) / (exitDur * 0.55));
        if (enter <= 0 || leave >= 1) return;
        const cx = wx + (ci ? ctx.measureText(chars.slice(0, ci).join("")).width : 0);
        ctx.fillText(ch, cx, base + (1 - enter) * lineH - leave * lineH);
      });

      const exitY = -easeInCubic((t - leaveAt(0)) / (exitDur * 0.55)) * lineH;
      if (wi === active && exitY > -lineH) {
        const fill = Math.min(1, (t - wd.start) / Math.max(0.12, wd.end - wd.start));
        const barH = Math.max(2, px * 0.055 * (1 + punch * 0.9));
        ctx.fillStyle = pal.accent;
        ctx.fillRect(wx, base + px * 0.15 + exitY, widths[wi] * easeOutCubic(fill), barH);
      }
    }
    ctx.restore();
  });
}
