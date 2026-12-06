import { captionStack, captionWeight, fontById, type CaptionFont, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { easeInOutCubic, easeOutCubic, UI_FONT_STACK, upperWord, withAlpha, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette, KineticPaletteId } from "../types";

/** A line starts scrolling into the reading place this long before its first word, over SCROLL seconds. */
const LEAD = 0.22;
const SCROLL = 0.42;
/** Line spacing inside a wrapped lyric, as a share of the lyric size (tight, editorial). */
const LINE_H = 1.12;
/** Space between two lyric lines, as a share of the lyric size. */
const LINE_GAP = 0.36;

/** Opacity of the lines around the one being sung, and of its words still to come. */
const PAST_A = 0.4;
const NEXT_A = 0.5;
const AHEAD_A = 0.62;

/** The card's own colours for each palette: a two-stop gradient, its ink, and the stage around it. */
interface CardLook {
  top: string;
  bottom: string;
  ink: string;
  /** Stage ground: centre glow and edge. */
  stageIn: string;
  stageOut: string;
}

const LOOKS: Record<KineticPaletteId, CardLook> = {
  gece: { top: "#1F3568", bottom: "#131E40", ink: "#FFFFFF", stageIn: "#18233F", stageOut: "#05070D" },
  mercan: { top: "#BD394C", bottom: "#7A1E34", ink: "#FFFFFF", stageIn: "#3A121B", stageOut: "#0D0406" },
  firuze: { top: "#106674", bottom: "#0A3D49", ink: "#FFFFFF", stageIn: "#0C2F36", stageOut: "#03090B" },
  neon: { top: "#166E3E", bottom: "#0C3E24", ink: "#FFFFFF", stageIn: "#0E3020", stageOut: "#030A06" },
  krem: { top: "#EFE6D5", bottom: "#E0D3BC", ink: "#141413", stageIn: "#F6F2EA", stageOut: "#E6DDCD" },
};

/** One word placed in its line: offsets from the line's top-left. */
interface PlacedWord {
  text: string;
  x: number;
  y: number;
  w: number;
  word: Word;
}

/** One lyric line, wrapped to the card's body once. */
interface LyricLine {
  words: PlacedWord[];
  height: number;
  /** Top of the line in the stacked list. */
  top: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Layout {
  card: Rect & { r: number; pad: number };
  /** The clipped region the lyrics scroll in, the lyric size and the reading place (y of the active line's top). */
  body: Rect & { px: number; read: number };
  /** Footer: hairline y, row centre y, and its text size. */
  foot: { line: number; mid: number; px: number };
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * "Kart": the share-lyrics card of a music app's story. A richly coloured
 * rounded card holds the lyrics in bold, left-aligned lines: the line being
 * sung bright, its words lighting up as they are said, the lines before and
 * after it dimmed, the stack scrolling up as each new line comes and fading
 * out softly at the card's top and bottom. A footer under a hairline shows the
 * running time, a "Lyrics" label and a tiny equalizer dancing with the voice.
 * On its own stage the card sits on a dark ambient glow of its colour; over a
 * picture the ground stays clear and the card floats with a soft shadow.
 * Everything is a function of t.
 */
export class KartScene {
  private groups: Cue[];
  private readonly total: number;
  /** Laid out on the first draw (it measures with the canvas), again when the font or size changes. */
  private lines: LyricLine[] | null = null;
  private linesKey = "";
  private footMetrics: { px: number; cell: number; colonW: number } | null = null;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
  ) {
    // Lines as they are sung; an aligned text's own lines always start anew (Word.cue).
    this.groups = buildCues(words, { gap: 1.0, maxDuration: 7, maxChars: 34 });
    this.total = Math.max(0.001, words.reduce((m, w) => Math.max(m, w.end), 0));
  }

  private get tr() {
    return this.lang.toLowerCase().startsWith("tr");
  }

  private layout(): Layout {
    const { W, H } = this;
    const aspect = W / H;
    const landscape = aspect > 1.25;
    const portrait = aspect < 0.8;
    const cw = W * (landscape ? 0.62 : portrait ? 0.86 : 0.8);
    const ch = H * (landscape ? 0.72 : portrait ? 0.54 : 0.68);
    const x = (W - cw) / 2;
    // A Story card sits a touch above centre.
    const y = (H - ch) / 2 - (portrait ? H * 0.015 : 0);
    const s = Math.min(cw, ch);
    const pad = Math.max(8, s * 0.075);
    const r = s * 0.065;

    const footPx = Math.max(7, Math.min(cw * (landscape ? 0.026 : 0.034), ch * 0.045));
    const footRow = footPx * 2.6;
    const line = y + ch - pad * 0.8 - footRow;
    const mid = line + footRow / 2 + footPx * 0.1;

    const by = y + pad;
    const bh = Math.max(0, line - pad * 0.45 - by);
    const bw = cw - pad * 2;
    const px = Math.max(6, Math.min(cw * (landscape ? 0.062 : portrait ? 0.084 : 0.072), bh / 4.4));
    return {
      card: { x, y, w: cw, h: ch, r, pad },
      body: { x: x + pad, y: by, w: bw, h: bh, px, read: by + bh * 0.3 },
      foot: { line, mid, px: footPx },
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
  ): void {
    const look = LOOKS[pal.id] ?? LOOKS.gece;
    const light = pal.id === "krem";
    const stage = backdrop === "stage";
    const font = fontById(fontId);
    const L = this.layout();
    const e = clamp01(energy);
    const p = clamp01(punch);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = "none";
    ctx.globalAlpha = 1;
    if (stage) this.drawStage(ctx, look, light, t, e);
    this.drawCard(ctx, L, look, light, stage, t, e);
    this.drawLyrics(ctx, L, font, look, light, t, p);
    this.drawFooter(ctx, L, look, light, t, e, p);
    ctx.restore();
  }

  /** A dark ambient glow of the card's colour behind it (a soft warm paper on krem), with a vignette. */
  private drawStage(ctx: OffscreenCanvasRenderingContext2D, look: CardLook, light: boolean, t: number, energy: number) {
    const { W, H } = this;
    const diag = Math.hypot(W, H);
    ctx.fillStyle = look.stageOut;
    ctx.fillRect(0, 0, W, H);
    const cx = W * (0.5 + 0.05 * Math.sin(t * 0.13));
    const cy = H * (0.46 + 0.04 * Math.cos(t * 0.11));
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, diag * (0.55 + energy * 0.04));
    g.addColorStop(0, look.stageIn);
    g.addColorStop(1, withAlpha(look.stageIn, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    // A faint wash of the card's own colour, breathing with the voice.
    const hx = W * (0.5 + 0.18 * Math.sin(t * 0.07 + 1.1));
    const hy = H * (0.5 + 0.14 * Math.cos(t * 0.09));
    const h = ctx.createRadialGradient(hx, hy, 0, hx, hy, diag * 0.42);
    h.addColorStop(0, withAlpha(look.top, (light ? 0.18 : 0.2) + energy * 0.08));
    h.addColorStop(1, withAlpha(look.top, 0));
    ctx.fillStyle = h;
    ctx.fillRect(0, 0, W, H);
    const v = ctx.createRadialGradient(W / 2, H / 2, diag * 0.22, W / 2, H / 2, diag * 0.62);
    v.addColorStop(0, "rgba(0, 0, 0, 0)");
    v.addColorStop(1, light ? "rgba(70, 50, 25, 0.1)" : "rgba(0, 0, 0, 0.5)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, W, H);
  }

  private drawCard(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    look: CardLook,
    light: boolean,
    stage: boolean,
    t: number,
    energy: number,
  ) {
    const { x, y, w, h, r } = L.card;
    const s = Math.min(w, h);
    const grad = ctx.createLinearGradient(x, y, x + w * 0.35, y + h);
    grad.addColorStop(0, look.top);
    grad.addColorStop(1, look.bottom);

    // Body with its drop shadow: deeper over footage so it floats, gentler on its own stage.
    ctx.save();
    ctx.shadowColor = light
      ? stage
        ? "rgba(70, 50, 25, 0.18)"
        : "rgba(0, 0, 0, 0.28)"
      : stage
        ? "rgba(0, 0, 0, 0.45)"
        : "rgba(0, 0, 0, 0.5)";
    ctx.shadowBlur = Math.min(32, s * (stage ? 0.12 : 0.1));
    ctx.shadowOffsetY = s * 0.035;
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.clip();
    // A soft light from the top-left corner, swelling a little with the voice.
    const lx = x + w * (0.2 + 0.04 * Math.sin(t * 0.21));
    const ly = y + h * 0.05;
    const glow = ctx.createRadialGradient(lx, ly, 0, lx, ly, Math.hypot(w, h) * 0.75);
    glow.addColorStop(0, light ? `rgba(255, 255, 255, ${0.35 + energy * 0.1})` : `rgba(255, 255, 255, ${0.09 + energy * 0.05})`);
    glow.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(x, y, w, h);
    // And a deeper shade at the bottom, under the footer.
    const shade = ctx.createLinearGradient(0, y + h * 0.55, 0, y + h);
    shade.addColorStop(0, "rgba(0, 0, 0, 0)");
    shade.addColorStop(1, light ? "rgba(90, 60, 25, 0.06)" : "rgba(0, 0, 0, 0.16)");
    ctx.fillStyle = shade;
    ctx.fillRect(x, y, w, h);
    ctx.restore();

    // Inner top-edge highlight, fading down the sides.
    const lw = Math.max(1, s * 0.004);
    const edge = ctx.createLinearGradient(0, y, 0, y + h * 0.35);
    edge.addColorStop(0, light ? "rgba(255, 255, 255, 0.7)" : "rgba(255, 255, 255, 0.14)");
    edge.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.save();
    ctx.lineWidth = lw;
    ctx.strokeStyle = edge;
    ctx.beginPath();
    ctx.roundRect(x + lw / 2, y + lw / 2, w - lw, h - lw, Math.max(0, r - lw / 2));
    ctx.stroke();
    if (light) {
      // A hairline keeps the paper card crisp on a paper stage.
      ctx.strokeStyle = "rgba(20, 20, 19, 0.08)";
      ctx.beginPath();
      ctx.roundRect(x + lw / 2, y + lw / 2, w - lw, h - lw, Math.max(0, r - lw / 2));
      ctx.stroke();
    }
    ctx.restore();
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
      const line = { words, height, top };
      top += height + px * LINE_GAP;
      return line;
    });
  }

  private drawLyrics(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    font: CaptionFont,
    look: CardLook,
    light: boolean,
    t: number,
    punch: number,
  ) {
    const gs = this.groups;
    const B = L.body;
    if (!gs.length || B.h <= 0 || B.w <= 0) return;
    const px = Math.round(B.px);
    ctx.save();
    ctx.font = `${captionWeight(font, 800)} ${px}px ${captionStack(font.id)}`;
    const key = `${font.id}|${px}|${Math.round(B.w)}`;
    if (!this.lines || this.linesKey !== key) {
      this.lines = this.layoutLines(ctx, B.w, px, !!font.capsOnly);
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
    const scroll = a ? lines[a - 1].top + (lines[a].top - lines[a - 1].top) * k : lines[0].top;
    const y0 = B.read - scroll;

    // The lyrics stay inside the card's body; the soft fades below keep the edges from cutting.
    ctx.beginPath();
    ctx.rect(B.x - px * 0.4, B.y, B.w + px * 0.8, B.h);
    ctx.clip();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const fade = Math.min(B.h * 0.3, px * 1.3);
    const top = B.y;
    const bottom = B.y + B.h;
    const ink = look.ink;
    const glow = light ? "rgba(255, 255, 255, 0.9)" : `rgba(255, 255, 255, ${0.45 + punch * 0.3})`;
    const lead = (px * LINE_H - px) / 2;

    for (let i = Math.max(0, a - 4); i < lines.length; i++) {
      const ln = lines[i];
      const ly = y0 + ln.top;
      if (ly > bottom) break;
      if (ly + ln.height < top) continue;
      const near = Math.max(0, 1 - Math.abs(i - pos));
      const dim = i < pos ? PAST_A : NEXT_A;
      for (const pw of ln.words) {
        const wy = ly + pw.y + lead;
        // Alpha falloff at the clip's top and bottom.
        const edge = clamp01((wy + px - top) / fade) * clamp01((bottom - wy) / fade);
        if (edge <= 0.01) continue;
        const w = pw.word;
        const spoken = t >= w.end;
        const active = !spoken && t >= w.start;
        const state = spoken || active ? 1 : AHEAD_A;
        const alpha = (near * state + (1 - near) * dim) * edge;
        if (alpha <= 0.01) continue;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = ink;
        if (active && near > 0.5) {
          // The word being said: lifted a hair and softly glowing.
          const life = clamp01((t - w.start) / Math.max(0.12, w.end - w.start));
          const lift = easeOutCubic(Math.min(1, life * 3)) * (1 - life * 0.5);
          const sc = 1 + 0.035 * lift + punch * 0.012;
          ctx.save();
          ctx.translate(B.x + pw.x, wy + px * 0.5 - px * 0.05 * lift);
          ctx.scale(sc, sc);
          ctx.shadowColor = glow;
          ctx.shadowBlur = px * (light ? 0.5 : 0.32 + punch * 0.22);
          ctx.fillText(pw.text, 0, -px * 0.5);
          ctx.restore();
        } else {
          ctx.fillText(pw.text, B.x + pw.x, wy);
        }
      }
    }
    ctx.restore();
  }

  private drawFooter(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    look: CardLook,
    light: boolean,
    t: number,
    energy: number,
    punch: number,
  ) {
    const { x, w, pad } = L.card;
    const { line, mid, px: fpx } = L.foot;
    const left = x + pad;
    const right = x + w - pad;
    ctx.save();

    // Hairline.
    ctx.fillStyle = light ? "rgba(20, 20, 19, 0.12)" : "rgba(255, 255, 255, 0.18)";
    ctx.fillRect(left, Math.round(line), right - left, Math.max(1, Math.round(fpx * 0.09)));

    // Equalizer on the right.
    const bars = 4;
    const barW = Math.max(1.5, fpx * 0.22);
    const barGap = barW * 0.75;
    const eqW = bars * barW + (bars - 1) * barGap;
    const eqX = right - eqW;
    const eqMax = fpx * 1.05;
    const eqBase = mid + eqMax / 2;
    const playing = t >= 0 && t <= this.total + 0.3;
    ctx.fillStyle = withAlpha(look.ink, light ? 0.78 : 0.9);
    for (let i = 0; i < bars; i++) {
      const wave = 0.5 + 0.5 * Math.sin(t * (6.1 + i * 1.9) + i * 1.7) * Math.sin(t * (2.3 + i * 0.8) + i);
      const lvl = playing ? clamp01(0.2 + energy * (0.4 + 0.6 * wave) * 1.25 + punch * 0.32 * (i % 2 ? 0.7 : 1)) : 0.16;
      const bh = Math.max(barW, eqMax * lvl);
      ctx.beginPath();
      ctx.roundRect(eqX + i * (barW + barGap), eqBase - bh, barW, bh, barW / 2);
      ctx.fill();
    }

    // Time · label on the left, the time's digits in fixed cells so it never jitters.
    const rpx = Math.round(fpx);
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.font = `700 ${rpx}px ${UI_FONT_STACK}`;
    if (!this.footMetrics || this.footMetrics.px !== rpx) {
      let cell = 0;
      for (const d of "0123456789") cell = Math.max(cell, ctx.measureText(d).width);
      const colonW = Math.max(ctx.measureText(":").width, fpx * 0.3);
      this.footMetrics = { px: rpx, cell, colonW };
    }
    const { cell, colonW } = this.footMetrics;
    ctx.fillStyle = withAlpha(look.ink, light ? 0.82 : 0.9);
    let cx = left;
    for (const c of mmss(Math.min(Math.max(0, t), this.total))) {
      const cw = c === ":" ? colonW : cell;
      ctx.fillText(c, cx + cw / 2, mid);
      cx += cw;
    }
    const dotR = Math.max(1, fpx * 0.1);
    const gap = fpx * 0.55;
    ctx.fillStyle = withAlpha(look.ink, light ? 0.4 : 0.45);
    ctx.beginPath();
    ctx.arc(cx + gap + dotR, mid, dotR, 0, Math.PI * 2);
    ctx.fill();

    const lx = cx + gap * 2 + dotR * 2;
    const label = this.tr ? "Şarkı Sözü" : "Lyrics";
    const room = eqX - fpx * 0.8 - lx;
    ctx.textAlign = "left";
    ctx.font = `600 ${rpx}px ${UI_FONT_STACK}`;
    const text = label;
    if (room > 0 && ctx.measureText(text).width <= room) {
      ctx.fillStyle = withAlpha(look.ink, light ? 0.6 : 0.68);
      ctx.fillText(text, lx, mid);
    }
    ctx.restore();
  }

  destroy(): void {
    this.lines = null;
    this.groups = [];
    this.footMetrics = null;
  }
}
