import { captionStack, fontById, type CaptionFont, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { easeInOutCubic, easeOutCubic, UI_FONT_STACK, upperWord, withAlpha, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** A line starts scrolling into the reading place this long before its first word, over SCROLL seconds. */
const LEAD = 0.32;
const SCROLL = 0.55;
/** Line spacing, as a share of the lyric size. */
const LINE_H = 1.2;
/** Space between two lyric lines, as a share of the lyric size. */
const LINE_GAP = 0.62;

/** One word placed in its line: offsets from the line's top-left. */
interface PlacedWord {
  text: string;
  x: number;
  y: number;
  w: number;
  word: Word;
}

/** One lyric line, wrapped to the lyric column once. */
interface LyricLine {
  words: PlacedWord[];
  height: number;
  /** Centre of the line in the stacked list. */
  mid: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the three zones of the lock screen go in this frame. */
interface Layout {
  /** Clock: centre x, top of the block, numeral size, and whether the subtitle shows. */
  clock: { cx: number; top: number; size: number; label: boolean; labelPx: number };
  lyrics: Rect & { px: number; read: number };
  /** Card: its box and the unit `b` everything inside is sized from. */
  card: Rect & { b: number; transport: boolean };
}

/** Card height for unit b: padding, artwork row, scrubber, times and (maybe) the transport row. */
const cardHeight = (b: number, transport: boolean) => b * (3.4 + (transport ? 1.25 : 0));

/** Height of the clock block (lock / subtitle row and numerals). */
const clockHeight = (size: number, labelPx: number) => labelPx * 2.1 + size * 0.74;

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

function mmss(sec: number, pad: boolean): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${pad ? String(m).padStart(2, "0") : m}:${String(r).padStart(2, "0")}`;
}

/** Text cut to maxW with an ellipsis. `ctx` holds the font. */
function fitText(ctx: OffscreenCanvasRenderingContext2D, text: string, maxW: number): string {
  if (maxW <= 0) return "";
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(chars.slice(0, mid).join("").trimEnd() + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo ? chars.slice(0, lo).join("").trimEnd() + "…" : "";
}

/**
 * "Çalar": a phone lock screen while a song plays. A big clock counting the
 * time on top, the lyrics in the middle (the line being sung bright, its words
 * lighting up as they are said, the lines before and after dimmed, scrolling
 * up as a lyrics screen does) and a frosted "now playing" card below with the
 * cover, a little equalizer, the scrubber and the transport buttons. On a
 * landscape frame the clock and the card share a column on the left and the
 * lyrics take the right. Over a picture the background stays clear.
 * Everything is a function of t.
 */
export class CalarScene {
  private groups: Cue[];
  private readonly total: number;
  /** Laid out on the first draw (it measures with the canvas), again when the font changes. */
  private lines: LyricLine[] | null = null;
  private linesKey = "";
  private trackTitle = "";
  private clockMetrics: { px: number; cell: number; colonW: number; capH: number } | null = null;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
  ) {
    // Lines as they are sung; an aligned text's own lines always start anew (Word.cue).
    this.groups = buildCues(words, { gap: 1.0, maxDuration: 7, maxChars: 42 });
    this.total = Math.max(0.001, words.reduce((m, w) => Math.max(m, w.end), 0));
  }

  private get tr() {
    return this.lang.toLowerCase().startsWith("tr");
  }

  private layout(): Layout {
    const { W, H } = this;
    const s = Math.min(W, H);
    const aspect = W / H;

    if (aspect > 1.25) {
      // Landscape: clock over the card in a column on the left, lyrics on the right.
      const pad = H * 0.08;
      const colW = Math.min(W * 0.36, H * 0.9);
      const colX = pad * 1.2;
      const size = H * 0.17;
      const labelPx = H * 0.032;
      let b = colW / 10;
      const room = H - pad * 2 - clockHeight(size, labelPx) - pad * 0.8;
      const transport = b >= 22 && cardHeight(b, true) <= room;
      if (!transport && cardHeight(b, false) > room) b = room / cardHeight(1, false);
      const ch = cardHeight(b, transport);
      const group = clockHeight(size, labelPx) + pad * 0.8 + ch;
      const top = (H - group) / 2;
      const lx = colX + colW + pad * 1.5;
      const lw = W - lx - pad * 1.2;
      const lh = H - pad * 2;
      const px = Math.min(H * 0.07, lw * 0.065, lh / 6.2);
      return {
        clock: { cx: colX + colW / 2, top, size, label: false, labelPx },
        lyrics: { x: lx, y: pad, w: lw, h: lh, px, read: pad + lh * 0.5 },
        card: { x: colX, y: top + clockHeight(size, labelPx) + pad * 0.8, w: colW, h: ch, b, transport },
      };
    }

    // Portrait and square: clock on top, lyrics in the middle, card at the bottom.
    const tall = aspect < 0.8;
    const pad = tall ? W * 0.075 : s * 0.065;
    const size = tall ? W * 0.25 : s * 0.15;
    const labelPx = tall ? W * 0.036 : s * 0.028;
    const top = tall ? H * 0.065 : pad * 0.8;
    const clockBottom = top + clockHeight(size, labelPx);
    const cw = tall ? W - pad * 2 : Math.min(W - pad * 2, s * 0.8);
    let b = cw / 10;
    const bottomPad = tall ? H * 0.055 : pad;
    const minLyrics = s * (tall ? 0.42 : 0.3);
    const roomFor = (h: number) => H - bottomPad - h - pad * 0.7 - (clockBottom + pad * 0.7);
    const transport = H / W >= 1.3 && b >= 22 && roomFor(cardHeight(b, true)) >= minLyrics;
    if (!transport) {
      const maxCard = H - bottomPad - pad * 1.4 - clockBottom - minLyrics;
      if (cardHeight(b, false) > maxCard) b = Math.max(maxCard, s * 0.12) / cardHeight(1, false);
    }
    const ch = cardHeight(b, transport);
    const cy = H - bottomPad - ch;
    const ly = clockBottom + pad * 0.7;
    const lh = Math.max(0, cy - pad * 0.7 - ly);
    const lw = W - pad * 2;
    const px = Math.min(tall ? W * 0.07 : s * 0.058, lh / 5.6);
    return {
      clock: { cx: W / 2, top, size, label: tall, labelPx },
      lyrics: { x: pad, y: ly, w: lw, h: lh, px, read: ly + lh * 0.46 },
      card: { x: (W - cw) / 2, y: cy, w: cw, h: ch, b, transport },
    };
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    fontId: FontId,
    backdrop: KineticBackdrop,
    t: number,
    energy: number,
    punch: number,
    preview = false,
  ): void {
    const light = pal.id === "krem";
    const stage = backdrop === "stage";
    const font = fontById(fontId);
    const L = this.layout();
    const e = clamp01(energy);
    const p = clamp01(punch);

    ctx.save();
    if (stage) this.drawBackdrop(ctx, pal, t, e);

    const fg = light ? pal.text : "#ffffff";
    // Over footage everything gets a soft shadow (a light one on the cream veil) so it reads on any picture.
    const shadow = stage ? null : light ? "rgba(255, 255, 255, 0.6)" : "rgba(0, 0, 0, 0.5)";

    this.drawClock(ctx, L, fg, shadow, t);
    this.drawLyrics(ctx, L, font, pal, fg, shadow, light, t, p, preview);
    this.drawCard(ctx, L, pal, fg, light, stage, t, e, p);
    ctx.restore();
  }

  /** An Apple-style mesh: soft glows of the palette drifting slowly over its background. */
  private drawBackdrop(ctx: OffscreenCanvasRenderingContext2D, pal: KineticPalette, t: number, energy: number) {
    const { W, H } = this;
    const diag = Math.hypot(W, H);
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);
    const blob = (x: number, y: number, r: number, color: string, a: number) => {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, withAlpha(color, a));
      g.addColorStop(0.55, withAlpha(color, a * 0.45));
      g.addColorStop(1, withAlpha(color, 0));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    };
    const breathe = 1 + energy * 0.08;
    blob(W * (0.22 + 0.08 * Math.sin(t * 0.11)), H * (0.18 + 0.06 * Math.cos(t * 0.09)), diag * 0.55 * breathe, pal.bgGlow, 0.95);
    blob(W * (0.85 + 0.06 * Math.cos(t * 0.07)), H * (0.62 + 0.08 * Math.sin(t * 0.08)), diag * 0.5 * breathe, pal.bgGlow, 0.8);
    blob(W * (0.5 + 0.18 * Math.sin(t * 0.05 + 1.3)), H * (0.92 + 0.05 * Math.sin(t * 0.13)), diag * 0.42 * breathe, pal.accent, 0.12 + energy * 0.1);
    blob(W * (0.12 + 0.05 * Math.cos(t * 0.06)), H * (0.78), diag * 0.3, pal.accent, 0.06 + energy * 0.05);
    // A gentle vignette keeps the edges calm.
    const v = ctx.createRadialGradient(W / 2, H / 2, diag * 0.25, W / 2, H / 2, diag * 0.62);
    v.addColorStop(0, "rgba(0, 0, 0, 0)");
    v.addColorStop(1, pal.id === "krem" ? "rgba(60, 40, 20, 0.08)" : "rgba(0, 0, 0, 0.35)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, W, H);
  }

  private drawClock(ctx: OffscreenCanvasRenderingContext2D, L: Layout, fg: string, shadow: string | null, t: number) {
    const { cx, top, size, label, labelPx } = L.clock;
    ctx.save();
    if (shadow) {
      ctx.shadowColor = shadow;
      ctx.shadowBlur = Math.min(20, size * 0.12);
      ctx.shadowOffsetY = size * 0.01;
    }

    // Lock glyph (and, on tall frames, the subtitle) above the numerals.
    const rowY = top + labelPx * 0.7;
    const lockH = labelPx * 1.05;
    ctx.fillStyle = withAlpha(fg, 0.86);
    ctx.strokeStyle = withAlpha(fg, 0.86);
    let lockX = cx - lockH * 0.35;
    if (label) {
      ctx.font = `600 ${Math.round(labelPx)}px ${UI_FONT_STACK}`;
      const text = this.tr ? "Şimdi Çalınıyor" : "Now Playing";
      const tw = ctx.measureText(text).width;
      const gap = labelPx * 0.5;
      const total = lockH * 0.7 + gap + tw;
      lockX = cx - total / 2;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, lockX + lockH * 0.7 + gap, rowY);
    }
    this.lockIcon(ctx, lockX, rowY, lockH);

    // Numerals in fixed cells, so the clock does not jitter as digits change.
    const px = Math.round(size);
    ctx.font = `700 ${px}px ${UI_FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    if (!this.clockMetrics || this.clockMetrics.px !== px) {
      let cell = 0;
      for (const d of "0123456789") cell = Math.max(cell, ctx.measureText(d).width);
      const colonW = Math.max(ctx.measureText(":").width * 1.25, px * 0.22);
      const capH = ctx.measureText("0").actualBoundingBoxAscent || px * 0.72;
      this.clockMetrics = { px, cell, colonW, capH };
    }
    const { cell, colonW, capH } = this.clockMetrics;
    const text = mmss(t, true);
    const widths = [...text].map((c) => (c === ":" ? colonW : cell * 0.98));
    const totalW = widths.reduce((a, w) => a + w, 0);
    const base = top + labelPx * 2.1 + capH;
    const g = ctx.createLinearGradient(0, base - capH, 0, base);
    g.addColorStop(0, withAlpha(fg, 0.97));
    g.addColorStop(1, withAlpha(fg, 0.82));
    ctx.fillStyle = g;
    let x = cx - totalW / 2;
    [...text].forEach((c, i) => {
      ctx.fillText(c, x + widths[i] / 2, c === ":" ? base - capH * 0.06 : base);
      x += widths[i];
    });
    ctx.restore();
  }

  /** A small padlock, its left edge at x, centred on y, h tall. */
  private lockIcon(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, h: number) {
    const w = h * 0.7;
    const bodyH = h * 0.56;
    const bodyY = y + h / 2 - bodyH;
    ctx.beginPath();
    ctx.roundRect(x, bodyY, w, bodyH, h * 0.1);
    ctx.fill();
    ctx.lineWidth = h * 0.11;
    ctx.lineCap = "round";
    const r = w * 0.3;
    ctx.beginPath();
    ctx.moveTo(x + w / 2 - r, bodyY);
    ctx.lineTo(x + w / 2 - r, bodyY - h * 0.1);
    ctx.arc(x + w / 2, bodyY - h * 0.1, r, Math.PI, 0);
    ctx.lineTo(x + w / 2 + r, bodyY);
    ctx.stroke();
  }

  private layoutLines(ctx: OffscreenCanvasRenderingContext2D, maxW: number, px: number, caps: boolean): LyricLine[] {
    const space = ctx.measureText(" ").width;
    const lineH = px * LINE_H;
    let top = 0;
    return this.groups.map((g) => {
      const texts = g.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text));
      const widths = texts.map((tx) => ctx.measureText(tx).width);
      const rows = wrapWords(widths, space, maxW);
      const words: PlacedWord[] = [];
      rows.forEach((ix, r) => {
        let x = 0;
        for (const i of ix) {
          words.push({ text: texts[i], x, y: r * lineH, w: widths[i], word: g.words[i] });
          x += widths[i] + space;
        }
      });
      const height = rows.length * lineH;
      const line = { words, height, mid: top + height / 2 };
      top += height + px * LINE_GAP;
      return line;
    });
  }

  private drawLyrics(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    font: CaptionFont,
    pal: KineticPalette,
    fg: string,
    shadow: string | null,
    light: boolean,
    t: number,
    punch: number,
    preview: boolean,
  ) {
    const gs = this.groups;
    const Z = L.lyrics;
    if (!gs.length || Z.h <= 0 || Z.px < 4) return;
    const px = Math.round(Z.px);
    ctx.save();
    ctx.font = `${font.weight} ${px}px ${captionStack(font.id)}`;
    const key = `${font.id}|${px}|${Math.round(Z.w)}`;
    if (!this.lines || this.linesKey !== key) {
      this.lines = this.layoutLines(ctx, Z.w, px, !!font.capsOnly);
      this.linesKey = key;
    }
    const lines = this.lines;

    // The line in the reading place, and how far the scroll to it has come.
    let a = 0;
    for (let lo = 0, hi = gs.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (gs[mid].start - LEAD <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const k = a ? easeInOutCubic((t - (gs[a].start - LEAD)) / SCROLL) : 1;
    const pos = a - 1 + k;
    const scroll = a ? lines[a - 1].mid + (lines[a].mid - lines[a - 1].mid) * k : lines[0].mid;
    const y0 = Z.read - scroll;

    // Lines never spill over the clock or the card.
    ctx.beginPath();
    ctx.rect(0, Z.y - px * 0.25, this.W, Z.h + px * 0.5);
    ctx.clip();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const glow = light ? withAlpha(pal.accent, 0.35 + punch * 0.2) : `rgba(255, 255, 255, ${0.5 + punch * 0.3})`;

    for (let i = Math.max(0, a - 3); i <= Math.min(lines.length - 1, a + 3); i++) {
      const ln = lines[i];
      const dist = Math.abs(i - pos);
      if (dist > 2.6) continue;
      const near = Math.max(0, 1 - dist);
      const dim = (i < pos ? 0.34 : 0.36) * clamp01(2.4 - dist);
      const s = 0.92 + 0.08 * near;
      const top = y0 + ln.mid;
      ctx.save();
      ctx.translate(Z.x, top);
      ctx.scale(s, s);
      ctx.translate(0, -ln.height / 2);
      const blur = Math.max(0, dist - 0.6) * px * 0.03;
      if (!preview && blur > 0.4) ctx.filter = `blur(${blur.toFixed(1)}px)`;
      for (const pw of ln.words) {
        const w = pw.word;
        const spoken = t >= w.end;
        const active = !spoken && t >= w.start;
        const state = spoken || active ? 1 : 0.52;
        const alpha = near * state + (1 - near) * dim;
        if (alpha <= 0.01) continue;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = fg;
        const y = pw.y + (px * LINE_H - px) / 2;
        if (active && near > 0.5) {
          // The word being said: gently lifted and glowing.
          const life = clamp01((t - w.start) / Math.max(0.12, w.end - w.start));
          const sc = 1 + 0.045 * easeOutCubic(Math.min(1, life * 3)) * (1 - life * 0.4) + punch * 0.015;
          ctx.save();
          ctx.translate(pw.x + pw.w / 2, y + px / 2);
          ctx.scale(sc, sc);
          ctx.shadowColor = glow;
          ctx.shadowBlur = Math.min(20, px * (0.35 + punch * 0.25));
          ctx.fillText(pw.text, -pw.w / 2, -px / 2);
          ctx.restore();
        } else {
          if (shadow && (!preview || near > 0.2)) {
            ctx.shadowColor = shadow;
            ctx.shadowBlur = Math.min(16, px * 0.28);
            ctx.shadowOffsetY = px * 0.02;
          }
          ctx.fillText(pw.text, pw.x, y);
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  private drawCard(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    pal: KineticPalette,
    fg: string,
    light: boolean,
    stage: boolean,
    t: number,
    energy: number,
    punch: number,
  ) {
    const { x, y, w, h, b, transport } = L.card;
    if (b < 4) return;
    const p = b * 0.42;
    const radius = b * 0.62;
    ctx.save();

    // Frosted glass: a soft shadow, a faint tint over footage, the glass and its hairline.
    ctx.save();
    ctx.shadowColor = light ? "rgba(60, 40, 20, 0.16)" : "rgba(0, 0, 0, 0.3)";
    ctx.shadowBlur = Math.min(24, b * 0.7);
    ctx.shadowOffsetY = b * 0.18;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    if (!stage && !light) {
      ctx.fillStyle = "rgba(0, 0, 0, 0.16)";
      ctx.fill();
      ctx.shadowColor = "transparent";
    }
    ctx.fillStyle = light ? "rgba(20, 20, 19, 0.07)" : "rgba(255, 255, 255, 0.12)";
    ctx.fill();
    ctx.restore();
    const sheen = ctx.createLinearGradient(0, y, 0, y + h);
    sheen.addColorStop(0, light ? "rgba(255, 255, 255, 0.28)" : "rgba(255, 255, 255, 0.07)");
    sheen.addColorStop(0.5, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = sheen;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
    ctx.lineWidth = Math.max(1, b * 0.02);
    ctx.strokeStyle = light ? "rgba(20, 20, 19, 0.12)" : "rgba(255, 255, 255, 0.18)";
    ctx.beginPath();
    ctx.roundRect(x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, w - ctx.lineWidth, h - ctx.lineWidth, radius);
    ctx.stroke();

    // Artwork.
    const A = b * 1.5;
    const ax = x + p;
    const ay = y + p;
    this.drawArtwork(ctx, pal, ax, ay, A, t, energy, punch);

    // Equalizer, top right.
    const bars = 4;
    const barW = b * 0.085;
    const barGap = b * 0.065;
    const eqW = bars * barW + (bars - 1) * barGap;
    const eqX = x + w - p - eqW;
    const eqBase = ay + b * 0.52;
    const eqMax = b * 0.46;
    ctx.fillStyle = light ? pal.accent : withAlpha(pal.accent, 0.95);
    const playing = t >= 0 && t <= this.total + 0.3;
    for (let i = 0; i < bars; i++) {
      const wave = 0.5 + 0.5 * Math.sin(t * (6.3 + i * 2.1) + i * 1.7) * Math.sin(t * (2.2 + i * 0.9) + i);
      const lvl = playing ? clamp01(0.18 + energy * (0.45 + 0.55 * wave) * 1.3 + punch * 0.35 * (i % 2 ? 0.7 : 1)) : 0.14;
      const bh = Math.max(barW, eqMax * lvl);
      ctx.beginPath();
      ctx.roundRect(eqX + i * (barW + barGap), eqBase - bh, barW, bh, barW / 2);
      ctx.fill();
    }

    // Title and track name.
    const tx = ax + A + b * 0.36;
    const tMax = eqX - b * 0.3 - tx;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = withAlpha(fg, 0.95);
    ctx.font = `700 ${Math.round(b * 0.38)}px ${UI_FONT_STACK}`;
    ctx.fillText(fitText(ctx, this.tr ? "Şimdi çalınıyor" : "Now Playing", tMax), tx, ay + A * 0.32);
    ctx.fillStyle = withAlpha(fg, 0.6);
    ctx.font = `500 ${Math.round(b * 0.32)}px ${UI_FONT_STACK}`;
    ctx.fillText(fitText(ctx, this.title(), eqX + eqW - tx), tx, ay + A * 0.72);

    // Scrubber.
    const prog = clamp01(t / this.total);
    const trackY = ay + A + b * 0.5;
    const trackH = Math.max(2, b * 0.08);
    const tl = x + p;
    const tw = w - p * 2;
    ctx.fillStyle = withAlpha(fg, light ? 0.14 : 0.22);
    ctx.beginPath();
    ctx.roundRect(tl, trackY - trackH / 2, tw, trackH, trackH / 2);
    ctx.fill();
    ctx.fillStyle = withAlpha(fg, 0.92);
    ctx.beginPath();
    ctx.roundRect(tl, trackY - trackH / 2, Math.max(trackH, tw * prog), trackH, trackH / 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(tl + tw * prog, trackY, trackH * (1.35 + punch * 0.25), 0, Math.PI * 2);
    ctx.fill();

    // Times.
    const timeY = trackY + b * 0.2 + b * 0.18;
    ctx.fillStyle = withAlpha(fg, 0.58);
    ctx.font = `600 ${Math.round(b * 0.28)}px ${UI_FONT_STACK}`;
    ctx.textAlign = "left";
    ctx.fillText(mmss(Math.min(t, this.total), false), tl, timeY);
    ctx.textAlign = "right";
    ctx.fillText(`-${mmss(Math.max(0, this.total - Math.max(0, t)), false)}`, tl + tw, timeY);

    // Transport.
    if (transport) {
      const cy = timeY + b * 0.18 + b * 0.62;
      const cx = x + w / 2;
      const S = b * 0.46;
      const off = Math.min(w * 0.24, b * 2.4);
      ctx.fillStyle = withAlpha(fg, 0.92);
      this.skipIcon(ctx, cx - off, cy, S, -1);
      this.skipIcon(ctx, cx + off, cy, S, 1);
      if (t <= this.total) {
        const bw = S * 0.3;
        ctx.beginPath();
        ctx.roundRect(cx - S * 0.36 - bw / 2, cy - S * 0.55, bw, S * 1.1, bw * 0.3);
        ctx.roundRect(cx + S * 0.36 - bw / 2, cy - S * 0.55, bw, S * 1.1, bw * 0.3);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(cx - S * 0.4, cy - S * 0.58);
        ctx.lineTo(cx + S * 0.6, cy);
        ctx.lineTo(cx - S * 0.4, cy + S * 0.58);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }

  /** Two triangles and a bar: previous (dir -1) or next (dir 1), centred on cx, cy. */
  private skipIcon(ctx: OffscreenCanvasRenderingContext2D, cx: number, cy: number, S: number, dir: 1 | -1) {
    const tw = S * 0.55;
    const th = S * 0.62;
    ctx.beginPath();
    for (const k of [-1, 0]) {
      const bx = cx + dir * (k * tw);
      ctx.moveTo(bx - dir * tw * 0.5, cy - th);
      ctx.lineTo(bx + dir * tw * 0.5, cy);
      ctx.lineTo(bx - dir * tw * 0.5, cy + th);
      ctx.closePath();
    }
    ctx.fill();
    const barX = cx + dir * tw * 0.5;
    ctx.beginPath();
    ctx.roundRect(barX - (dir > 0 ? 0 : S * 0.1), cy - th, S * 0.1, th * 2, S * 0.04);
    ctx.fill();
  }

  private drawArtwork(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    x: number,
    y: number,
    A: number,
    t: number,
    energy: number,
    punch: number,
  ) {
    const r = A * 0.2;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, A, A, r);
    ctx.clip();
    const g = ctx.createLinearGradient(x, y, x + A, y + A);
    g.addColorStop(0, pal.accent);
    g.addColorStop(0.62, pal.bgGlow);
    g.addColorStop(1, pal.bg);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, A, A);
    // A glow that breathes with the voice, and a sheen sweeping across now and then.
    const glow = ctx.createRadialGradient(x + A * 0.25, y + A * 0.2, 0, x + A * 0.25, y + A * 0.2, A * 0.9);
    glow.addColorStop(0, withAlpha(pal.accent, 0.35 + energy * 0.35 + punch * 0.2));
    glow.addColorStop(1, withAlpha(pal.accent, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(x, y, A, A);
    const phase = ((t * 0.22) % 1.6) - 0.3;
    const sx = x + A * phase * 1.4;
    const sh = ctx.createLinearGradient(sx - A * 0.4, y, sx + A * 0.4, y + A);
    const sa = 0.1 + energy * 0.12 + punch * 0.2;
    sh.addColorStop(0, "rgba(255, 255, 255, 0)");
    sh.addColorStop(0.5, `rgba(255, 255, 255, ${sa.toFixed(3)})`);
    sh.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = sh;
    ctx.fillRect(x, y, A, A);
    ctx.restore();

    // Hairline edge.
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = Math.max(1, A * 0.012);
    ctx.beginPath();
    ctx.roundRect(x, y, A, A, r);
    ctx.stroke();

    // Beamed eighth notes.
    const u = A / 10;
    const pop = 1 + punch * 0.06;
    ctx.translate(x + A / 2, y + A / 2);
    ctx.scale(pop, pop);
    ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
    ctx.shadowColor = "rgba(0, 0, 0, 0.25)";
    ctx.shadowBlur = Math.min(20, u * 0.6);
    const head = (hx: number, hy: number) => {
      ctx.beginPath();
      ctx.ellipse(hx, hy, u * 1.05, u * 0.78, -0.42, 0, Math.PI * 2);
      ctx.fill();
    };
    head(-u * 1.8, u * 2.1);
    head(u * 1.9, u * 1.5);
    const stem = u * 0.36;
    ctx.fillRect(-u * 1.8 + u * 0.72, -u * 2.6, stem, u * 4.6);
    ctx.fillRect(u * 1.9 + u * 0.72, -u * 3.2, stem, u * 4.6);
    ctx.beginPath();
    ctx.moveTo(-u * 1.8 + u * 0.72, -u * 2.6);
    ctx.lineTo(u * 1.9 + u * 0.72 + stem, -u * 3.2);
    ctx.lineTo(u * 1.9 + u * 0.72 + stem, -u * 2.1);
    ctx.lineTo(-u * 1.8 + u * 0.72, -u * 1.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /** The "track name": the opening words, like a song title. */
  private title(): string {
    if (!this.trackTitle && this.groups.length) {
      this.trackTitle = this.groups[0].words
        .slice(0, 6)
        .map((w) => w.text)
        .join(" ")
        .replace(/[.,;:!?…]+$/u, "");
    }
    return this.trackTitle;
  }

  destroy(): void {
    this.groups = [];
    this.lines = null;
    this.linesKey = "";
    this.trackTitle = "";
    this.clockMetrics = null;
  }
}
