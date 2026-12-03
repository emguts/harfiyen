import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { BLOCK_W, blockAt, buildCameraWorld, cameraAt, lineAt, REF, type CamState, type CamWorld } from "../../kineticCamera";
import { contrastText, upperWord } from "../drawUtils";
import type { KineticPalette } from "../types";

/**
 * "Kamera": words are placed in a 2D world with scale hierarchy and 90° turns;
 * a virtual camera pans, zooms and rotates to center the active word while
 * keeping earlier words in view around it.
 */
export class CameraScene {
  private readonly groups: Cue[];
  private world: CamWorld | null = null;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private fontId: FontId,
    private lang: string,
    private loud: Set<Word>,
  ) {
    this.groups = buildCues(words, { gap: 0.7, maxDuration: 4.8, maxChars: 56, maxWords: 7 });
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    t: number,
    energy: number,
    punch: number,
  ) {
    const { W, H, fontId } = this;
    const font = fontById(fontId);
    const css = (sz: number) => `${font.weight} ${Math.round(sz * 100) / 100}px ${captionStack(font.id)}`;
    const world = (this.world ??= buildCameraWorld(
      this.groups,
      {
        width: (text) => {
          ctx.font = css(REF);
          return ctx.measureText(text).width;
        },
        cap: (() => {
          ctx.font = css(REF);
          return ctx.measureText("H").actualBoundingBoxAscent || REF * 0.72;
        })(),
      },
      (text) => upperWord(text, this.lang),
      this.loud,
      this.lang,
      W,
      H,
    ));
    if (!world.blocks.length) return;
    const cur = blockAt(world, t);
    if (cur < 0) return;
    const last = world.blocks[world.blocks.length - 1];
    const fade = 1 - Math.max(0, Math.min(1, (t - last.end - 3) / 0.5));
    if (fade <= 0) return;

    const short = Math.min(W, H);
    const cam = cameraAt(world, t);
    const jolt = punch * short * 0.009;
    const rnd = (x: number) => {
      const v = Math.sin(x * 12.9898) * 43758.5453;
      return v - Math.floor(v) - 0.5;
    };
    const smoothRnd = (x: number) => {
      const i = Math.floor(x);
      const f = x - i;
      const u = f * f * (3 - 2 * f);
      return rnd(i) + (rnd(i + 1) - rnd(i)) * u;
    };
    const jx = smoothRnd(t * 14) * jolt;
    const jy = smoothRnd(t * 14 + 7.3) * jolt;
    const view = (c: CamState) => {
      const zoom = Math.max(1e-4, c.zoom * (1 + energy * 0.03));
      ctx.translate(W / 2 + jx, H / 2 + jy);
      ctx.scale(zoom, zoom);
      ctx.rotate(-c.angle);
      ctx.translate(-c.x, -c.y);
      return zoom;
    };

    ctx.save();
    const zoom = view(cam);
    const minStep = (short * 0.09) / zoom;
    const step = BLOCK_W * 0.06 * Math.pow(2, Math.max(0, Math.ceil(Math.log2(Math.max(1e-6, minStep / (BLOCK_W * 0.06))))));
    const reach = Math.hypot(W, H) / zoom / 2;
    const dot = Math.max(1.5, short / 420) / zoom;
    ctx.globalAlpha = fade;
    ctx.fillStyle = pal.muted;
    for (let gx = Math.floor((cam.x - reach) / step) * step; gx <= cam.x + reach; gx += step) {
      for (let gy = Math.floor((cam.y - reach) / step) * step; gy <= cam.y + reach; gy += step) {
        ctx.fillRect(gx - dot / 2, gy - dot / 2, dot, dot);
      }
    }
    ctx.restore();

    const before = cameraAt(world, t - 1 / 30);
    const zoomRatio = cam.zoom > 0 && before.zoom > 0 ? Math.abs(Math.log(cam.zoom / before.zoom)) : 0;
    const moved =
      Math.hypot(cam.x - before.x, cam.y - before.y) * cam.zoom +
      Math.abs(cam.angle - before.angle) * short * 0.5 +
      zoomRatio * short;
    const smear = Math.min(1, Math.max(0, (moved - short * 0.02) / (short * 0.06)));
    if (smear > 0) {
      ctx.save();
      view(cameraAt(world, t - 1 / 35));
      this.drawWords(ctx, pal, world, cur, t, fade * 0.28 * smear, css);
      ctx.restore();
    }
    ctx.save();
    view(cam);
    this.drawWords(ctx, pal, world, cur, t, fade, css);
    ctx.restore();
  }

  private drawWords(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    world: CamWorld,
    cur: number,
    t: number,
    alpha: number,
    css: (px: number) => string,
  ) {
    ctx.textBaseline = "alphabetic";
    const cap = world.capRef;
    let said: Word | null = null;
    for (const l of world.blocks[cur].lines) for (const it of l.items) if (it.word.start <= t) said = it.word;
    const b0 = world.blocks[cur];
    const travelIn = Math.max(0, Math.min(1, (t - b0.enter) / Math.max(0.2, b0.start - b0.enter)));

    for (let bi = Math.max(0, cur - 3); bi <= cur; bi++) {
      const b = world.blocks[bi];
      const dim = bi === cur ? 1 : bi === cur - 1 ? 1 - 0.78 * travelIn : 0.22;
      ctx.save();
      ctx.translate(b.ox, b.oy);
      ctx.rotate(b.angle);
      for (const line of b.lines) {
        const placed = lineAt(line, t);
        if (!placed) continue;
        const baseline = line.top + placed.h;
        for (const p of placed.items) {
          const it = p.item;
          const px = REF * it.f;
          const current = bi === cur && it.word === said;
          ctx.save();
          ctx.globalAlpha = alpha * dim * p.enter * (it.stop ? 0.78 : 1);
          ctx.font = css(px);
          if (it.tag) {
            ctx.translate(p.x + cap * it.f * p.s, baseline);
            ctx.rotate(-Math.PI / 2);
            ctx.scale(p.s, p.s);
            ctx.fillStyle = current ? pal.accent : pal.text;
            ctx.fillText(it.text, 0, 0);
            ctx.restore();
            continue;
          }
          const w = it.w * p.s;
          const capH = cap * it.f * p.s;
          const grow = 0.55 + 0.45 * p.enter;
          ctx.translate(p.x + w / 2 + (1 - p.enter) * REF * 0.5 * p.s, baseline - capH / 2);
          ctx.scale(p.s * grow, p.s * grow);
          ctx.translate(-it.w / 2, (cap * it.f) / 2);
          if (current && it.loud && !it.stop) {
            const padX = px * 0.2;
            const padY = px * 0.14;
            ctx.fillStyle = pal.accent;
            ctx.beginPath();
            ctx.roundRect(-padX, -cap * it.f - padY, it.w + padX * 2, cap * it.f + padY * 2, px * 0.16);
            ctx.fill();
            ctx.fillStyle = contrastText(pal.accent);
          } else {
            ctx.fillStyle = current || (it.loud && it.word.start <= t) ? pal.accent : pal.text;
          }
          ctx.fillText(it.text, 0, 0);
          ctx.restore();
        }
      }
      ctx.restore();
    }
  }

  destroy() {
    this.world = null;
  }
}
