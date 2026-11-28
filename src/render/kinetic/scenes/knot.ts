import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import type { Cue } from "../../../lib/cues";
import type { Kinetic3DStage } from "../../kinetic3d";
import { easeInCubic, easeOutCubic, groupAt, upperWord, withAlpha, wrapWords } from "../drawUtils";
import type { KineticPalette } from "../types";

// The WebGL2 stage (kinetic3d.ts) is only needed by "dugum": it is fetched when that style is first used.
let Stage3D: typeof Kinetic3DStage | null = null;
let stage3DLoad: Promise<void> | null = null;

/** Loads the 3D knot stage's code; resolves once drawKnotScene can draw the knot. */
export function loadStage3D(): Promise<void> {
  return (stage3DLoad ??= import("../../kinetic3d").then(
    (m) => {
      Stage3D = m.Kinetic3DStage;
    },
    (err) => {
      stage3DLoad = null;
      throw err;
    },
  ));
}

let sharedStage3D: Kinetic3DStage | null = null;
let stage3DRefs = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function cancelIdleDispose() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

export function acquireStage3D() {
  cancelIdleDispose();
  stage3DRefs++;
}

export function releaseStage3D() {
  stage3DRefs = Math.max(0, stage3DRefs - 1);
  if (stage3DRefs === 0 && sharedStage3D) {
    cancelIdleDispose();
    // Brief grace window so palette/font tweaks on "dugum" reuse the compiled WebGL2 shaders,
    // while switching away from "dugum" or unmounting frees the context and MSAA/DoF VRAM.
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (stage3DRefs === 0) disposeStage3D();
    }, 1500);
  }
}

/** Immediately destroys the shared WebGL2 3D knot stage and releases all GPU resources. */
export function disposeStage3D() {
  cancelIdleDispose();
  if (sharedStage3D) {
    sharedStage3D.destroy();
    sharedStage3D = null;
  }
}

function getStage3D(): Kinetic3DStage | null {
  cancelIdleDispose();
  if (!Stage3D) return null;
  return (sharedStage3D ??= new Stage3D());
}

export function drawKnotScene(
  ctx: OffscreenCanvasRenderingContext2D,
  groups: Cue[],
  W: number,
  H: number,
  pal: KineticPalette,
  fontId: FontId,
  lang: string,
  loud: Set<Word>,
  t: number,
  energy: number,
  punch: number,
) {
  if (!groups.length) return;
  const gi3 = groupAt(groups, t, 0.8);
  const ci = gi3 >= 0 ? gi3 : 0;
  const g3 = groups[ci];
  let active3 = 0;
  for (let i = 0; i < g3.words.length && g3.words[i].start <= t; i++) active3 = i;
  // Until the stage's code has arrived only the line is drawn.
  getStage3D()?.render(ctx, W, H, g3, active3, t, energy, punch, fontId, pal, lang, loud);

  drawKnotLine(ctx, groups, W, H, pal, fontId, lang, loud, t, punch);
}

/**
 * The knot's line again, in front and in focus: on the knot the type is
 * decoration, this is what is read. The whole line is there from the start
 * (unsaid words dimmed, so the eye can read ahead), the spoken word is in
 * the accent, and a soft scrim in the palette's ground keeps it clear of the
 * knot behind. The line comes into focus from slightly larger, like the DoF.
 */
function drawKnotLine(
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
  const gi = groupAt(groups, t, 0.6);
  if (gi < 0) return;
  const g = groups[gi];
  let active = 0;
  for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;

  const next = groups[gi + 1];
  const until = Math.min(g.end + 0.6, next ? next.start : Infinity);
  const inP = easeOutCubic((t - g.start + 0.05) / 0.35);
  const vis = inP * (1 - easeInCubic((t - (until - 0.22)) / 0.22));
  if (vis <= 0) return;

  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;
  const texts = g.words.map((w) => upperWord(w.text, lang));

  const maxW = W * 0.8;
  let px = Math.max(16, Math.round(short * 0.075));
  ctx.font = css(px);
  const longest = Math.max(0, ...texts.map((tx) => ctx.measureText(tx).width));
  if (longest > maxW) {
    px = Math.max(8, Math.floor((px * maxW) / longest));
    ctx.font = css(px);
  }
  const widths = texts.map((tx) => ctx.measureText(tx).width);
  const space = px * 0.28;
  const lines = wrapWords(widths, space, maxW);
  if (!lines.length) return;
  const lineWidth = (ln: number[]) => ln.reduce((a, i, n) => a + widths[i] + (n ? space : 0), 0);
  const capH = ctx.measureText("H").actualBoundingBoxAscent || px * 0.72;
  const lineH = px * 1.18;
  const blockH = lines.length * lineH;
  const top = (H - blockH) / 2;

  // Scrim: an ellipse of the ground colour behind the block.
  const rx = Math.max(1, Math.max(...lines.map(lineWidth)) * 0.62 + px);
  const ry = Math.max(1, blockH * 0.75 + px);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.scale(1, ry / rx);
  const scrim = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  scrim.addColorStop(0, withAlpha(pal.bg, 0.78 * vis));
  scrim.addColorStop(0.6, withAlpha(pal.bg, 0.5 * vis));
  scrim.addColorStop(1, withAlpha(pal.bg, 0));
  ctx.fillStyle = scrim;
  ctx.fillRect(-rx, -rx, rx * 2, rx * 2);
  ctx.restore();

  ctx.save();
  const enter = 1 + 0.06 * (1 - inP);
  ctx.translate(W / 2, H / 2);
  ctx.scale(enter, enter);
  ctx.translate(-W / 2, -H / 2);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.font = css(px);
  ctx.shadowColor = pal.bg;
  ctx.shadowBlur = px * 0.35;
  lines.forEach((ln, li) => {
    const base = top + li * lineH + (lineH + capH) / 2;
    let x = (W - lineWidth(ln)) / 2;
    for (const wi of ln) {
      const wd = g.words[wi];
      const said = wd.start <= t;
      const isActive = wi === active && said;
      ctx.save();
      ctx.globalAlpha = vis * (said ? 1 : 0.3);
      ctx.fillStyle = isActive || (said && loud.has(wd)) ? pal.accent : pal.text;
      if (isActive) {
        const pop = 1 + 0.1 * (1 - easeOutCubic((t - wd.start) / 0.22)) + punch * 0.05;
        const cx = x + widths[wi] / 2;
        const cy = base - capH / 2;
        ctx.translate(cx, cy);
        ctx.scale(pop, pop);
        ctx.translate(-cx, -cy);
      }
      ctx.fillText(texts[wi], x, base);
      ctx.restore();
      x += widths[wi] + space;
    }
  });
  ctx.restore();
}
