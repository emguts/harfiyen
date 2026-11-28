import Matter from "matter-js";
import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { capBoxHalf, contrastText, upperWord } from "../drawUtils";
import type { KineticPalette } from "../types";

/** Pre-baked Matter.js word metadata and per-frame (x, y, angle) trajectories. */
interface BakedPhysicsWord {
  text: string;
  start: number;
  end: number;
  px: number;
  w: number;
  h: number;
  /** Baseline Y offset from the box center: half the capital height, so capitals sit centred as in captions. */
  baselineY: number;
  /** Height of the spoken word's pill: room for İ's dot and Ç's tail, the same for every word of a size. */
  pillH: number;
  loud: boolean;
  /** First simulation frame where this word exists. */
  firstFrame: number;
  /** Last simulation frame where this word is still on screen. */
  lastFrame: number;
  /** Interleaved [x, y, angle] for frames firstFrame..lastFrame. */
  frames: Float32Array;
}

const PHYS_FPS = 60;
const MAX_ACTIVE_BODIES = 7;
/** Safety upper bound on how long a released/stuck body can remain simulated past its word end. */
const MAX_BODY_LIFETIME_SEC = 20;

/**
 * The last fall worked out for each word list, with what else it depends on. The preview builds a
 * new renderer for every settings change, and the style cards have word lists of their own.
 */
const physicsCache = new WeakMap<
  Word[],
  { W: number; H: number; font: FontId; lang: string; loudness: Float32Array | null; baked: BakedPhysicsWord[] }
>();

function bakeMatterPhysics(
  ctx: OffscreenCanvasRenderingContext2D,
  words: Word[],
  W: number,
  H: number,
  fontId: FontId,
  lang: string,
  loud: Set<Word>,
): BakedPhysicsWord[] {
  if (!words.length) return [];
  const short = Math.min(W, H);
  const font = fontById(fontId);
  const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;
  const basePx = Math.max(22, Math.round(short * 0.11));

  // Uncapped duration so recordings >10 min bake properly; empty gaps are fast-forwarded below.
  const endT = Math.max(0, (words.at(-1)?.end ?? 0) + 1.2);
  const totalFrames = Math.max(1, Math.ceil(endT * PHYS_FPS));

  const engine = Matter.Engine.create({
    gravity: { x: 0, y: (short / 900) * 1.65, scale: 0.001 },
  });
  const world = engine.world;

  try {
    const floorY = H * 0.82;
    const wallT = 120;
    const wallPad = W * 0.05;
    const floor = Matter.Bodies.rectangle(W / 2, floorY + wallT / 2, W * 2, wallT, {
      isStatic: true,
      restitution: 0.4,
      friction: 0.2,
      collisionFilter: { category: 0x0001, mask: 0x0002 },
    });
    const leftWall = Matter.Bodies.rectangle(wallPad - wallT / 2, H / 2, wallT, H * 3, {
      isStatic: true,
      restitution: 0.4,
      friction: 0.05,
      collisionFilter: { category: 0x0001, mask: 0x0002 },
    });
    const rightWall = Matter.Bodies.rectangle(W - wallPad + wallT / 2, H / 2, wallT, H * 3, {
      isStatic: true,
      restitution: 0.4,
      friction: 0.05,
      collisionFilter: { category: 0x0001, mask: 0x0002 },
    });
    Matter.Composite.add(world, [floor, leftWall, rightWall]);

    interface SimItem {
      meta: BakedPhysicsWord;
      body: Matter.Body;
      spawnFrame: number;
      released: boolean;
      history: number[];
    }

    const items: SimItem[] = words.map((wd, i) => {
      const text = upperWord(wd.text, lang);
      const isLoud = loud.has(wd);
      const len = [...text].length;
      const scale = isLoud ? 1.28 : len <= 3 ? 0.85 : len >= 9 ? 0.88 : 1.05;
      const px = Math.min(basePx * scale, (W * 0.72) / Math.max(1, len * 0.62));
      ctx.font = css(px);
      const m = ctx.measureText(text);
      const tw = m.width;
      const capH = ctx.measureText("H").actualBoundingBoxAscent || px * 0.72;
      const baselineY = capH / 2;
      const w = tw + px * 0.34;
      const h = capH + px * 0.28;
      const pillH = Math.max(h, capBoxHalf(ctx, capH, px * 0.1) * 2);

      const seed = Math.sin((i * 37 + 13) * 12.9898) * 43758.5453;
      const frac = seed - Math.floor(seed) - 0.5;
      const maxOffset = Math.max(20, (W - wallPad * 2 - w) * 0.38);
      const x0 = W / 2 + frac * maxOffset * 2;
      const y0 = -h * 0.7;

      const body = Matter.Bodies.rectangle(x0, y0, w, h, {
        restitution: 0.45,
        friction: 0.12,
        frictionAir: 0.012,
        density: 0.002,
        chamfer: { radius: Math.min(w, h) * 0.18 },
        collisionFilter: { category: 0x0002, mask: 0x0001 | 0x0002 },
      });
      Matter.Body.setAngle(body, frac * 0.34);
      Matter.Body.setVelocity(body, { x: -frac * (short * 0.008), y: short * 0.012 });
      Matter.Body.setAngularVelocity(body, -frac * 0.06);

      const spawnFrame = Math.max(0, Math.min(totalFrames - 1, Math.floor(wd.start * PHYS_FPS)));
      return {
        meta: {
          text,
          start: wd.start,
          end: wd.end,
          px,
          w,
          h,
          baselineY,
          pillH,
          loud: isLoud,
          firstFrame: spawnFrame,
          lastFrame: spawnFrame,
          frames: new Float32Array(0),
        },
        body,
        spawnFrame,
        released: false,
        history: [],
      };
    });

    const spawned: SimItem[] = [];
    let nextIdx = 0;

    const finalizeItem = (it: SimItem) => {
      it.meta.frames = new Float32Array(it.history);
      it.history.length = 0;
    };

    for (let f = 0; f < totalFrames; f++) {
      // Fast-forward over silent gaps when no bodies are active on stage.
      if (!spawned.length) {
        if (nextIdx >= items.length) break;
        if (items[nextIdx].spawnFrame > f) f = items[nextIdx].spawnFrame;
      }

      const simT = f / PHYS_FPS;
      while (nextIdx < items.length && items[nextIdx].spawnFrame <= f) {
        const it = items[nextIdx++];
        const prevWord = nextIdx >= 2 ? items[nextIdx - 2] : null;
        const pauseBreak = prevWord && it.meta.start - prevWord.meta.end >= 1.1;
        if (pauseBreak) {
          for (const old of spawned) {
            if (!old.released) {
              old.released = true;
              old.body.collisionFilter.mask = 0;
              Matter.Body.setVelocity(old.body, { x: old.body.velocity.x, y: short * 0.01 });
            }
          }
        }
        Matter.Composite.add(world, it.body);
        spawned.push(it);

        const activeOnStage = spawned.filter((s) => !s.released);
        while (activeOnStage.length > MAX_ACTIVE_BODIES) {
          const oldest = activeOnStage.shift()!;
          oldest.released = true;
          oldest.body.collisionFilter.mask = 0;
          Matter.Body.setVelocity(oldest.body, { x: oldest.body.velocity.x, y: short * 0.008 });
        }

        if (it.meta.loud) {
          for (const other of activeOnStage) {
            if (other !== it) {
              Matter.Body.setVelocity(other.body, {
                x: other.body.velocity.x + (other.body.position.x < it.body.position.x ? -3 : 3),
                y: other.body.velocity.y - short * 0.011,
              });
            }
          }
        }
      }

      Matter.Engine.update(engine, 1000 / PHYS_FPS);

      for (let i = 0; i < spawned.length; i++) {
        const it = spawned[i];
        const offstage = it.body.position.y - it.meta.h > H * 1.25 && simT > it.meta.end + 0.5;
        const timedOut = it.released && simT > it.meta.end + MAX_BODY_LIFETIME_SEC;
        if (offstage || timedOut) {
          Matter.Composite.remove(world, it.body);
          finalizeItem(it);
          spawned.splice(i--, 1);
          continue;
        }
        it.history.push(it.body.position.x, it.body.position.y, it.body.angle);
        it.meta.lastFrame = f;
      }
    }

    for (const it of spawned) finalizeItem(it);
    return items.map((it) => it.meta);
  } finally {
    Matter.World.clear(world, false);
    Matter.Engine.clear(engine);
  }
}

export class PhysicsScene {
  private baked: BakedPhysicsWord[] | null = null;

  constructor(
    private words: Word[],
    private W: number,
    private H: number,
    private fontId: FontId,
    private lang: string,
    private loudness: Float32Array | null,
    private loud: Set<Word>,
  ) {}

  private ensureBaked(ctx: OffscreenCanvasRenderingContext2D): BakedPhysicsWord[] {
    if (this.baked) return this.baked;
    const { words, W, H, fontId, lang, loudness } = this;
    const c = physicsCache.get(words);
    if (c && c.W === W && c.H === H && c.font === fontId && c.lang === lang && c.loudness === loudness) {
      return (this.baked = c.baked);
    }
    const baked = bakeMatterPhysics(ctx, words, W, H, fontId, lang, this.loud);
    physicsCache.set(words, { W, H, font: fontId, lang, loudness, baked });
    return (this.baked = baked);
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    t: number,
    energy: number,
    punch: number,
  ) {
    const baked = this.ensureBaked(ctx);
    if (!baked.length) return;

    const { W, H, fontId } = this;
    const short = Math.min(W, H);
    const font = fontById(fontId);
    const css = (sz: number) => `${font.weight} ${Math.round(sz)}px ${captionStack(font.id)}`;

    let active = -1;
    for (let i = 0; i < baked.length && baked[i].start <= t; i++) active = i;
    if (active < 0) return;

    const floorY = H * 0.82;
    const wallPad = W * 0.05;
    ctx.strokeStyle = pal.muted;
    ctx.lineWidth = Math.max(2, Math.round(short / 420));
    ctx.beginPath();
    ctx.moveTo(wallPad, floorY);
    ctx.lineTo(W - wallPad, floorY);
    ctx.stroke();

    const exactFrame = t * PHYS_FPS;
    const f0 = Math.floor(exactFrame);
    const frac = exactFrame - f0;

    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "center";

    for (let i = 0; i <= active; i++) {
      const bw = baked[i];
      if (f0 < bw.firstFrame || f0 > bw.lastFrame || !bw.frames.length) continue;
      const idx0 = Math.min(bw.lastFrame - bw.firstFrame, Math.max(0, f0 - bw.firstFrame)) * 3;
      const idx1 = Math.min(bw.frames.length - 3, idx0 + 3);
      const x = bw.frames[idx0] + (bw.frames[idx1] - bw.frames[idx0]) * frac;
      const y = bw.frames[idx0 + 1] + (bw.frames[idx1 + 1] - bw.frames[idx0 + 1]) * frac;
      const angle = bw.frames[idx0 + 2] + (bw.frames[idx1 + 2] - bw.frames[idx0 + 2]) * frac;

      if (y - bw.h > H * 1.1) continue;

      const isCurrent = i === active;
      const pulse = isCurrent ? 1 + energy * 0.06 + punch * 0.08 : 1;

      const yAt = (f: number) => bw.frames[(f - bw.firstFrame) * 3 + 1];
      let squash = 0;
      for (let d = 0; d < 6; d++) {
        const f = f0 - d;
        if (f - 2 < bw.firstFrame || f > bw.lastFrame) continue;
        const decel = yAt(f - 1) - yAt(f - 2) - (yAt(f) - yAt(f - 1));
        if (decel > 0) squash = Math.max(squash, decel * Math.exp(-d / 2.5));
      }
      squash = Math.min(0.18, (squash / short) * 6);

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.scale(pulse * (1 + squash), pulse * (1 - squash));
      ctx.font = css(bw.px);

      if (isCurrent) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = bw.px * 0.32;
        ctx.shadowOffsetY = bw.px * 0.08;
        ctx.fillStyle = pal.accent;
        ctx.beginPath();
        ctx.roundRect(-bw.w / 2, -bw.pillH / 2, bw.w, bw.pillH, bw.px * 0.18);
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.fillStyle = contrastText(pal.accent);
        ctx.fillText(bw.text, 0, bw.baselineY);
      } else {
        ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
        ctx.shadowBlur = bw.px * 0.22;
        ctx.shadowOffsetY = bw.px * 0.05;
        ctx.fillStyle = bw.loud ? pal.accent : pal.text;
        ctx.fillText(bw.text, 0, bw.baselineY);
      }
      ctx.restore();
    }
  }

  destroy() {
    this.baked = null;
  }
}
