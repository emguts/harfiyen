// Rasterises the caption for a moment in time into a small canvas. Used by
// both the live preview (2D canvas over the <video>) and the WebGPU burn-in,
// so what you preview is what gets written into the video.

import type { Word } from "../engine";
import { buildCues, type Cue } from "../lib/cues";
import { groupPos } from "../lib/lineStyle";
import { hasDottedI, TRANSCRIPT_LANG } from "../lib/lang";
import { censorWord, contrastText, drawSpeakerTag, layoutSpeakerTag, PixelScratch } from "./drawHelpers";
import { loudWords } from "./emphasis";
import { captionCss, fontById } from "./fonts";
import { presetById, type CaptionSettings, type Preset } from "./style";
import type { Box, Faces } from "../faces";
import { placeAway, zonesDuring } from "../faces/avoid";

export interface CaptionImage {
  source: OffscreenCanvas;
  /** Changes whenever the pixels change. */
  key: string;
  /** Placement in frame pixels, before scaling around the box centre. */
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
  /**
   * Frosted glass behind the caption: corner radius, and how far in from the
   * image's edges it starts (the image has room around it for blur, and the
   * speaker's name above it), in caption pixels.
   */
  panel: { radius: number; insetX: number; insetTop: number; insetBottom: number } | null;
  /** Frame size the caption was laid out for. */
  frameW: number;
  frameH: number;
}

const POP_IN = 0.16;
/** A word grows in over WORD_IN seconds (wordIn presets), redrawn in WORD_STEPS steps. */
const WORD_IN = 0.15;
const WORD_STEPS = 12;
/** A caption kept off the faces looks back this many lines for where to stay (awayFromFaces). */
const STICKY_BACK = 6;
/** Seconds a word takes to come out of blur ("focus" drifts up, "sharpen" shrinks into place). */
const FOCUS_IN = { focus: 0.3, sharpen: 0.35 };
/** Redraws per second while something moves: above any frame rate, so every frame differs. */
const LIVE_RATE = 240;
/** Size of a word said loudly ("Sesle vurgula"), relative to the others. */
const LOUD = 1.3;
/** Slant (tan of 12°) of an italic in a font that has none of its own. */
const SLANT = 0.2126;
const easeOutBack = (x: number) => 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2);

let nextRendererId = 1;

export class CaptionRenderer {
  /** Part of every image key: a new renderer (new words or style) never reuses old pixels. */
  private readonly id = nextRendererId++;
  private preset: Preset;
  private groups: Cue[];
  private canvas = new OffscreenCanvas(8, 8);
  private pixelScratch = new PixelScratch();
  private cached: CaptionImage | null = null;
  private destroyed = false;
  /** Words said louder than those around them, drawn larger. */
  private loud: Set<Word>;
  /** Per group, the speaker whose name goes above it (the first caption of their turn), or -1. */
  private tags: number[];
  /** Per group kept off the faces, its top: decided once, so it never moves while it shows. */
  private placed = new Map<Cue, number>();
  /** Per group index, where the faces are while it shows. */
  private zones = new Map<number, Box[]>();

  constructor(
    words: Word[],
    private s: CaptionSettings,
    private W: number,
    private H: number,
    /** Speech loudness (BandTracker.takeLoudness), for "Sesle vurgula"; null without it. */
    loudness: Float32Array | null = null,
    /** Language of the words; decides how they are uppercased. */
    private lang: string = TRANSCRIPT_LANG,
    /** The speakers' names to show (the words carry `speaker`); null not to. One speaker needs no name. */
    private speakers: string[] | null = null,
    /** The faces on this frame (faces/avoid.ts: facesOnFrame), to keep the captions off; null not to. */
    private faces: Faces | null = null,
  ) {
    this.preset = presetById(s.preset);
    this.groups = buildCues(words, this.preset.grouping);
    this.loud = s.voiceEmphasis && loudness ? loudWords(words, loudness) : new Set();
    const named = speakers && speakers.length > 1;
    const speakerOf = (g: Cue | undefined) => g?.words[0]?.speaker;
    this.tags = this.groups.map((g, i) => {
      const sp = speakerOf(g);
      return named && sp !== undefined && sp < speakers.length && speakerOf(this.groups[i - 1]) !== sp ? sp : -1;
    });
  }

  /** Caption for time t (seconds), or null when nothing is on screen. */
  frame(t: number): CaptionImage | null {
    if (this.destroyed || this.s.hidden) return null;
    const gi = this.groupAt(t);
    if (gi < 0) return null;
    const g = this.groups[gi];
    let active = -1;
    for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;
    // Guard active === -1 when a cue's first word starts slightly after g.start (e.g. float drift).
    const step =
      this.preset.wordIn === "grow"
        ? active >= 0
          ? Math.min(WORD_STEPS, Math.max(0, Math.floor(((t - g.words[active].start) / WORD_IN) * WORD_STEPS)))
          : 0
        : WORD_STEPS;
    const { wordIn, effect } = this.preset;
    const moving =
      (wordIn === "focus" || wordIn === "sharpen"
        ? g.words.some((w) => t >= w.start && t - w.start < FOCUS_IN[wordIn])
        : false) ||
      (effect === "fill" && g.words.some((w) => t >= w.start && t < w.end));
    const live = moving ? Math.floor(t * LIVE_RATE) : -1;
    const key = `${this.id}|${gi}|${effect === "none" ? 0 : active}|${step}|${live}`;
    if (this.cached?.key !== key) this.cached = this.draw(g, gi, active, step / WORD_STEPS, t, key, this.tags[gi]);
    const since = t - g.start;
    const scale = this.preset.pop && since < POP_IN ? 0.78 + 0.22 * easeOutBack(Math.max(0, since) / POP_IN) : 1;
    return { ...this.cached, scale };
  }

  /** Releases the rasterisation canvas and pixel-censor scratch buffers. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.pixelScratch.destroy();
    this.cached = null;
  }

  private groupAt(t: number): number {
    const gs = this.groups;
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
    const holdMax = this.preset.effect === "none" ? 0.6 : 0.3;
    const until = Math.min(gs[i].end + holdMax, i + 1 < gs.length ? gs[i + 1].start : Infinity);
    return t < until ? i : -1;
  }

  /**
   * grow: how far the active word has grown in, 0..1 (1 without wordIn); t: the time, for words that move;
   * speaker: whose name goes above the caption, or -1.
   */
  private draw(g: Cue, gi: number, active: number, grow: number, t: number, key: string, speaker: number): CaptionImage {
    const { s, W, H, preset } = this;
    const font = fontById(s.font);
    const upper = s.uppercase || (font.capsOnly && hasDottedI(this.lang));
    const texts = g.words.map((w) => (upper ? w.text.toLocaleUpperCase(this.lang) : w.text));
    const size = g.words.map((w) => (this.loud.has(w) ? LOUD : 1));
    const css = (sz: number) => captionCss(font, sz, { weight: s.weight, italic: s.italic });
    const slant = !!s.italic && !font.italicFiles;
    const ctx = this.canvas.getContext("2d")!;
    const track = "letterSpacing" in ctx ? (s.tracking ?? 0) : 0;
    const setFont = (sz: number) => {
      ctx.font = css(sz);
      if (track) ctx.letterSpacing = `${track * sz}px`;
    };
    const wordWidth = (tx: string, sz: number) => ctx.measureText(tx).width - track * sz;
    let px = Math.max(10, Math.round(Math.min(W, H) * s.size));
    setFont(px);
    const longest = Math.max(0, ...texts.map((tx, i) => wordWidth(tx, px) * size[i]));
    const pads =
      (s.background === "box" ? 1 : s.background === "glass" ? 1.2 : 0.7) +
      (s.background === "outline" ? 0.24 : 0) +
      (preset.effect === "box" ? 0.64 : 0);
    const need = longest + px * pads;
    if (need > W * 0.86) px = Math.max(10, Math.floor((px * W * 0.86) / need));
    setFont(px);

    const widths = texts.map((tx, i) => wordWidth(tx, px) * size[i]);
    const space = ctx.measureText(" ").width;
    const stroke = s.background === "outline" ? Math.max(2, px * 0.12) : 0;
    const wordPad = preset.effect === "box" ? px * 0.16 : 0;
    const padX = s.background === "box" ? px * 0.5 : s.background === "glass" ? px * 0.6 : stroke + px * 0.35 + wordPad;
    const padY = s.background === "box" ? px * 0.24 : s.background === "glass" ? px * 0.3 : stroke + px * 0.25;
    const lineH = Math.round(px * 1.24);

    const maxW = W * 0.86 - padX * 2;
    const lines: number[][] = [[]];
    let lineW = 0;
    widths.forEach((w, i) => {
      const cur = lines[lines.length - 1];
      const add = (cur.length ? space + wordPad * 2 : 0) + w + wordPad * 2;
      if (cur.length && (lineW + add > maxW || g.words[i].br)) {
        lines.push([i]);
        lineW = w + wordPad * 2;
      } else {
        cur.push(i);
        lineW += add;
      }
    });
    const lineWidths = lines.map((l) => l.reduce((a, i, k) => a + widths[i] + wordPad * 2 + (k ? space : 0), 0));
    const lineHs = lines.map((l) => Math.round(lineH * Math.max(1, ...l.map((i) => size[i]))));
    const lineTops = lineHs.map((_, li) => padY + lineHs.slice(0, li).reduce((a, v) => a + v, 0));
    const w = Math.ceil(Math.max(1, ...lineWidths) + padX * 2);
    const h = Math.ceil(lineHs.reduce((a, v) => a + v, 0) + padY * 2);
    const blurs = preset.wordIn === "focus" || preset.wordIn === "sharpen";
    const grows = preset.wordIn === "sharpen" ? 0.15 : 0;
    const leanX = slant ? Math.ceil(px * 0.25 * Math.max(1, ...size)) : 0;
    const bleedX = Math.max(leanX, blurs ? Math.ceil(px * 0.6 + (Math.max(0, ...lineWidths) * grows) / 2) : 0);
    const bleedY = blurs ? Math.ceil(px * 0.6 + (Math.max(0, ...lineHs) * grows) / 2) : 0;
    const tag =
      speaker >= 0 && this.speakers?.[speaker]
        ? layoutSpeakerTag(ctx, s, W, this.lang, this.speakers[speaker], speaker, px, font, !!upper)
        : null;
    const top = tag ? tag.h + tag.space : 0;
    const ox = Math.ceil(Math.max(0, (tag?.w ?? 0) - w) / 2);
    const cw = w + ox * 2;

    this.canvas.width = cw + bleedX * 2;
    this.canvas.height = h + top + bleedY * 2;
    ctx.translate(bleedX + ox, bleedY + top);
    setFont(px);
    ctx.textBaseline = "alphabetic";
    const capH = ctx.measureText("H").actualBoundingBoxAscent;
    ctx.lineJoin = "round";

    if (s.background === "box") {
      ctx.fillStyle = "rgba(10, 16, 22, 0.72)";
      ctx.beginPath();
      ctx.roundRect(0, 0, w, h, px * 0.22);
      ctx.fill();
    }

    lines.forEach((line, li) => {
      let x = (w - lineWidths[li]) / 2;
      const lh = lineHs[li];
      const cy = lineTops[li] + lh / 2;
      for (const i of line) {
        if (preset.effect === "reveal" && i > active) {
          x += widths[i] + wordPad * 2 + space;
          continue;
        }
        const isActive = i === active;
        const censored = !!g.words[i].bleep && (s.censor === "blur" || s.censor === "bar");
        let color = g.words[i].color ?? s.textColor;
        ctx.globalAlpha = preset.effect === "karaoke" && i > active ? 0.45 : 1;
        ctx.save();
        if (size[i] !== 1) setFont(px * size[i]);
        if (size[i] !== 1 && preset.effect !== "fill") color = s.accentColor;
        if (isActive && grow < 1) {
          const e = 1 - Math.pow(1 - grow, 3);
          const k = 0.8 + 0.2 * e;
          const cx = x + wordPad + widths[i] / 2;
          ctx.globalAlpha *= e;
          ctx.translate(cx, cy);
          ctx.scale(k, k);
          ctx.translate(-cx, -cy);
        }
        if (preset.wordIn === "focus" || preset.wordIn === "sharpen") {
          const p = Math.min(1, Math.max(0, (t - g.words[i].start) / FOCUS_IN[preset.wordIn]));
          if (p < 1) {
            const e = 1 - Math.pow(1 - p, 3);
            ctx.globalAlpha *= e;
            if (preset.wordIn === "focus") ctx.translate(0, (1 - e) * px * 0.3);
            else {
              const k = 1 + grows * (1 - e);
              const cx = x + wordPad + widths[i] / 2;
              ctx.translate(cx, cy);
              ctx.scale(k, k);
              ctx.translate(-cx, -cy);
            }
            const blur = (1 - e) * px * (preset.wordIn === "focus" ? 0.35 : 0.5);
            if (blur > 0.05) ctx.filter = `blur(${blur.toFixed(2)}px)`;
          }
        }

        if (preset.effect === "box" && isActive && !censored) {
          ctx.fillStyle = s.accentColor;
          ctx.beginPath();
          ctx.roundRect(x, cy - lh * 0.47, widths[i] + wordPad * 2, lh * 0.94, px * 0.18);
          ctx.fill();
          color = contrastText(s.accentColor);
        } else if (preset.effect === "color" && isActive) {
          color = s.accentColor;
        }

        const tx = x + wordPad;
        const ty = cy + (capH * size[i]) / 2;
        const boxed = preset.effect === "box" && isActive;
        if (censored) {
          if (s.censor === "blur") {
            this.pixelScratch.draw(ctx, texts[i], color, stroke * size[i], tx, ty, cy, widths[i], lh, px * size[i]);
          } else {
            censorWord(ctx, tx, cy, widths[i], lh, px * size[i]);
          }
          ctx.restore();
          x += widths[i] + wordPad * 2 + space;
          continue;
        }
        if (slant) {
          ctx.translate((-SLANT * capH * size[i]) / 2, ty);
          ctx.transform(1, 0, -SLANT, 1, 0, 0);
          ctx.translate(0, -ty);
        }
        if (s.background === "outline" && !boxed) {
          ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
          ctx.lineWidth = stroke * 2 * size[i];
          ctx.strokeText(texts[i], tx, ty);
        }
        if (s.background === "shadow") {
          ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
          ctx.shadowBlur = px * 0.3;
          ctx.shadowOffsetY = px * 0.05;
        } else if (s.background === "glass" && !boxed) {
          ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
          ctx.shadowBlur = px * 0.12;
          ctx.shadowOffsetY = px * 0.03;
        }
        ctx.fillStyle = color;
        ctx.fillText(texts[i], tx, ty);
        if (preset.effect === "fill" && i <= active) {
          const wd = g.words[i];
          const p = wd.end > wd.start ? Math.min(1, Math.max(0, (t - wd.start) / (wd.end - wd.start))) : 1;
          if (p > 0) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(tx, cy - lh, widths[i] * p, lh * 2);
            ctx.clip();
            ctx.shadowColor = "transparent";
            ctx.fillStyle = s.accentColor;
            ctx.fillText(texts[i], tx, ty);
            ctx.restore();
          }
        }
        ctx.restore();
        x += widths[i] + wordPad * 2 + space;
      }
    });
    ctx.globalAlpha = 1;
    if (tag) {
      ctx.setTransform(1, 0, 0, 1, bleedX + Math.round((cw - tag.w) / 2), bleedY);
      drawSpeakerTag(ctx, s, tag);
    }

    const baseMargin = H > W ? 0.16 : 0.08;
    const position = groupPos(g.words) ?? s.position;
    const margin = position === "bottom" && s.bottomMargin !== undefined ? s.bottomMargin : baseMargin;
    const y0 = position === "top" ? H * baseMargin : position === "middle" ? (H - h) / 2 : H * (1 - margin) - h;
    const y = this.awayFromFaces(g, gi, y0, h, top, cw);
    return {
      source: this.canvas,
      key,
      x: (W - cw) / 2 - bleedX,
      y: y - top - bleedY,
      w: cw + bleedX * 2,
      h: h + top + bleedY * 2,
      scale: 1,
      panel:
        s.background === "glass" ? { radius: px * 0.32, insetX: bleedX + ox, insetTop: bleedY + top, insetBottom: bleedY } : null,
      frameW: W,
      frameH: H,
    };
  }

  /**
   * The top of group `g`'s caption (`i` its index in `groups`, known from frame()) (`h` high, `cw` wide, the speaker's name `top` above it): `y0`, unless that
   * covers a face while it shows; then as near as it can be without (faces/avoid.ts). Decided on its first frame.
   * A caption that has to move stays where the ones before it went when that is clear too: the few before it are
   * placed again here, taken as the same size, so the answer does not hang on which frames were drawn first.
   */
  private awayFromFaces(g: Cue, i: number, y0: number, h: number, top: number, cw: number): number {
    const { faces, W, H, s } = this;
    if (!faces || s.avoidFaces === false) return y0;
    const had = this.placed.get(g);
    if (had !== undefined) return had;
    // The whole block, the name included, stays as far from the edges as the style's own places (phone UI).
    const margin = H > W ? 0.16 : 0.08;
    let block: number | undefined;
    for (let j = Math.max(0, i - STICKY_BACK); j <= i; j++)
      block = placeAway(this.zonesOf(j), W, H, (W - cw) / 2, (W + cw) / 2, h + top, y0 - top, H * margin, H * (1 - margin) - h - top, block);
    const y = block! + top;
    this.placed.set(g, y);
    return y;
  }

  /** Where the faces are while group `i` shows (and a little after, up to the next). */
  private zonesOf(i: number): Box[] {
    let z = this.zones.get(i);
    if (!z) {
      const g = this.groups[i];
      const next = this.groups[i + 1];
      z = zonesDuring(this.faces!, g.start, Math.min(g.end + 0.6, next ? next.start : Infinity));
      this.zones.set(i, z);
    }
    return z;
  }
}
