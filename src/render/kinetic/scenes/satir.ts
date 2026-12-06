import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { easeInOutCubic, upperWord, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** A line comes to the reading place this long before its first word, over SCROLL seconds. */
const LEAD = 0.35;
const SCROLL = 0.5;

/** One line, wrapped to the frame: its rows and height, laid out once. */
interface FlowLine {
  rows: string[];
  height: number;
  /** Top of the line in the scrolling list. */
  top: number;
}

/**
 * "Satır akışı": every line in a list that scrolls up, as in a lyrics screen. The line being
 * sung sits in the reading place, bright, sharp and full size; the others are dimmed (those
 * gone by more than those to come, which can be read ahead) and softer the further away
 * they are. The letters never change, so it stays easy on the eye.
 */
export class SatirScene {
  private groups: Cue[];
  /** Laid out on first draw (it measures with the canvas). */
  private lines: FlowLine[] | null = null;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
  ) {
    // Lines as they are sung; an aligned text's own lines always start anew (Word.cue). A narrow
    // frame wraps a line onto more rows rather than splitting it.
    this.groups = buildCues(words, { gap: 1.2, maxDuration: 9, maxChars: 48 });
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    fontId: FontId,
    backdrop: KineticBackdrop,
    t: number,
    preview = false,
  ) {
    const { W, H } = this;
    const gs = this.groups;
    if (!gs.length) return;
    const short = Math.min(W, H);
    const font = fontById(fontId);
    const px = Math.round(short * 0.068);
    ctx.font = `${font.weight} ${px}px ${captionStack(font.id)}`;
    const lineH = px * 1.18;
    const left = W * 0.08;
    const lines = (this.lines ??= this.layout(ctx, W - left * 2, lineH, px * 0.75, !!font.capsOnly));

    // The line in the reading place, and how far the scroll to it has come.
    let a = 0;
    for (let lo = 0, hi = gs.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (gs[mid].start - LEAD <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const e = a ? easeInOutCubic((t - (gs[a].start - LEAD)) / SCROLL) : 1;
    const pos = a - 1 + e;
    const scroll = a ? lines[a - 1].top + (lines[a].top - lines[a - 1].top) * e : lines[0].top;
    const y0 = H * 0.36 - scroll;

    const picture = backdrop === "video" || backdrop === "blur";
    const blurMax = short * 0.008;
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    lines.forEach((ln, i) => {
      const y = y0 + ln.top;
      if (y > H || y + ln.height < 0) return;
      const dist = Math.abs(i - pos);
      const near = Math.max(0, 1 - dist);
      const dim = i < pos ? 0.28 : Math.max(0.18, 0.45 - (dist - 1) * 0.08);
      const s = 0.94 + 0.06 * near;
      const blur = Math.min(blurMax, Math.max(0, dist - 0.5) * blurMax * 0.4);
      ctx.save();
      ctx.globalAlpha = dim + (1 - dim) * near;
      ctx.translate(left, y + ln.height / 2);
      ctx.scale(s, s);
      if (!preview && blur > 0.3) ctx.filter = `blur(${blur.toFixed(1)}px)`;
      if (picture) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.5)";
        ctx.shadowBlur = Math.min(20, px * 0.25);
      }
      ctx.fillStyle = pal.text;
      ln.rows.forEach((row, r) => ctx.fillText(row, 0, r * lineH - ln.height / 2 + (lineH - px) / 2));
      ctx.restore();
    });
  }

  /** The lines wrapped to maxW, stacked from the top of the list. `ctx` holds the font. */
  private layout(ctx: OffscreenCanvasRenderingContext2D, maxW: number, lineH: number, gap: number, caps: boolean): FlowLine[] {
    const space = ctx.measureText(" ").width;
    let top = 0;
    return this.groups.map((g) => {
      const texts = g.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text));
      const rows = wrapWords(
        texts.map((tx) => ctx.measureText(tx).width),
        space,
        maxW,
      ).map((ix) => ix.map((i) => texts[i]).join(" "));
      const line = { rows, height: rows.length * lineH, top };
      top += line.height + gap;
      return line;
    });
  }

  destroy() {
    this.groups = [];
    this.lines = null;
  }
}
