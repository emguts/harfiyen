import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import type { Cue } from "../../../lib/cues";
import { easeInOutCubic, easeOutBack, easeOutCubic, groupAt, type OutlineScratch, upperWord } from "../drawUtils";
import type { KineticPalette } from "../types";

/**
 * "Poster": giant background ghost word + multi-scale justified poster stack
 * in the center of the stage.
 */
export function drawPosterScene(
  ctx: OffscreenCanvasRenderingContext2D,
  groups: Cue[],
  W: number,
  H: number,
  pal: KineticPalette,
  fontId: FontId,
  lang: string,
  loud: Set<Word>,
  outline: OutlineScratch,
  t: number,
  energy: number,
  punch: number,
) {
  const gi = groupAt(groups, t, 0.45);
  if (gi < 0) return;
  const g = groups[gi];
  let active = 0;
  for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;

  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;
  const texts = g.words.map((w) => upperWord(w.text, lang));

  const ghostText = texts[active] ?? texts[0];
  if (ghostText) {
    ctx.save();
    const ghostPx = Math.round(short * (0.34 + energy * 0.04 + punch * 0.03));
    ctx.font = css(ghostPx);
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.strokeStyle = pal.muted;
    ctx.lineWidth = Math.max(2, ghostPx * 0.025);
    const drift = Math.sin(t * 0.8) * W * 0.03;
    outline.draw(ctx, ghostText, W / 2 + drift, H / 2);
    ctx.restore();
  }

  const rows: number[][] = [];
  for (let i = 0; i < g.words.length; ) {
    const len = [...texts[i]].length;
    const left = g.words.length - i;
    if (i + 1 < g.words.length && (len <= 3 || (rows.length >= 2 && left >= 2))) {
      rows.push([i, i + 1]);
      i += 2;
    } else {
      rows.push([i]);
      i++;
    }
  }

  const basePx = Math.max(16, Math.round(short * 0.09));
  const targetW = Math.min(W * 0.76, basePx * 6.0);
  const wordRel = g.words.map((w, i) => {
    if (loud.has(w)) return 1.25;
    return [...texts[i]].length <= 3 && g.words.length > 1 ? 0.84 : 1;
  });

  const rowMetrics = rows.map((row) => {
    const gap = basePx * 0.28;
    const natW = row.reduce((acc, i, idx) => {
      ctx.font = css(basePx * wordRel[i]);
      return acc + ctx.measureText(texts[i]).width + (idx ? gap : 0);
    }, 0);
    const fit = natW > 0 ? targetW / natW : 1;
    const scale = Math.min((W * 0.82) / Math.max(1, natW), Math.max(0.82, Math.min(1.52, fit)));
    const px = basePx * scale;
    const wordGap = px * 0.26;
    const widths = row.map((i) => {
      ctx.font = css(px * wordRel[i]);
      return ctx.measureText(texts[i]).width;
    });
    const totalW = widths.reduce((a, b) => a + b, 0) + wordGap * Math.max(0, row.length - 1);
    const maxWordPx = px * Math.max(...row.map((i) => wordRel[i]));
    const rowH = Math.round(maxWordPx * 1.15);
    return { row, px, wordGap, widths, totalW, rowH };
  });

  let visibleH = 0;
  const rowPresence = rowMetrics.map((m) => {
    const firstIdx = m.row[0];
    if (firstIdx > active) return 0;
    const e = easeOutCubic((t - g.words[firstIdx].start) / 0.22);
    visibleH += m.rowH * e;
    return e;
  });

  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  let curY = (H - visibleH) / 2;

  rowMetrics.forEach((m, ri) => {
    const presence = rowPresence[ri];
    if (presence <= 0) return;
    const cy = curY + (m.rowH * presence) / 2;
    curY += m.rowH * presence;

    let x = (W - m.totalW) / 2;
    m.row.forEach((wi, kIdx) => {
      const wWidth = m.widths[kIdx];
      if (wi <= active) {
        const wd = g.words[wi];
        const dt = Math.max(0, t - wd.start);
        const p = Math.min(1, dt / 0.24);
        const e = easeOutCubic(p);
        const spring = easeOutBack(p);
        const isCurrent = wi === active;
        const wPx = m.px * wordRel[wi];
        const wcx = x + wWidth / 2;

        ctx.save();
        ctx.font = css(wPx);
        const capH = ctx.measureText("H").actualBoundingBoxAscent || wPx * 0.72;
        const slideY = (1 - e) * m.rowH * 0.5;
        const scale = (0.72 + 0.28 * spring) * (isCurrent ? 1 + energy * 0.06 + punch * 0.05 : 1);

        ctx.globalAlpha = Math.min(1, e * 1.2) * (isCurrent ? 1 : 0.88);
        ctx.translate(wcx, cy + slideY);
        ctx.scale(scale, scale);
        ctx.translate(-wcx, -cy);

        const rp = (t - wd.start) / 0.34;
        if (rp < 1) {
          const a = easeInOutCubic(Math.min(1, rp * 2));
          const b = easeInOutCubic(Math.max(0, rp * 2 - 1));
          const barH = capH * 1.3;
          ctx.fillStyle = pal.accent;
          ctx.fillRect(x + wWidth * b, cy - barH / 2, wWidth * (a - b), barH);
        }
        if (rp >= 0.5) {
          ctx.shadowColor = "rgba(0, 0, 0, 0.5)";
          ctx.shadowBlur = wPx * 0.24;
          ctx.fillStyle = isCurrent || loud.has(wd) ? pal.accent : pal.text;
          ctx.fillText(texts[wi], x, cy + capH / 2);
        }
        ctx.restore();
      }
      x += wWidth + m.wordGap;
    });
  });
}
