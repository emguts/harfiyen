import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { upperWord, withAlpha } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** The flap wheel of the "Pano" board, in the order the flaps come round. */
const FLAP_WHEEL = [..." ABCÇDEFGĞHIİJKLMNOÖPQRSŞTUÜVWXYZ0123456789.,:;!?'-&"];
/** Seconds per flap. */
const FLAP_TIME = 0.045;
/** At most this many flaps per change; a longer way round skips letters. */
const MAX_FLAPS = 4;
/** Delay per column, so a change ripples left to right. */
const FLAP_STAGGER = 0.011;
/** A cue's flaps start this long before its first word (if the previous one is done by then). */
const BOARD_LEAD = 0.3;
/** After this long without speech the board clears. */
const BOARD_CLEAR = 2.5;

/** One cue on the board: a character per cell and the word it belongs to (-1: blank). */
interface BoardLayout {
  chars: string[];
  word: Int16Array;
}

/**
 * The flaps a cell goes through from `from` to `to`: the characters in
 * between on the wheel (thinned out past MAX_FLAPS), ending on `to`.
 */
function flapChain(from: string, to: string): string[] {
  if (from === to) return [to];
  const n = FLAP_WHEEL.length;
  const a = FLAP_WHEEL.indexOf(from);
  const b = FLAP_WHEEL.indexOf(to);
  if (a < 0 || b < 0) return [from, FLAP_WHEEL[(a + 7 + n) % n], to];
  const dist = (b - a + n) % n;
  const flaps = Math.min(MAX_FLAPS, dist);
  const chain = [from];
  for (let j = 1; j < flaps; j++) chain.push(FLAP_WHEEL[(a + Math.round((j * dist) / flaps)) % n]);
  chain.push(to);
  return chain;
}

/**
 * "Pano": an airport split-flap board. Like a real one it changes once and
 * then holds still: a cue's whole text flaps in, rippling left to right,
 * just before its first word, so it is settled and readable while it is
 * said; the spoken word then lights up in the accent without a flap. The
 * board clears after a long pause. A clock row on top ticks the time; its
 * lamp flashes with the voice. Everything is a function of t.
 */
export class BoardScene {
  private readonly cols: number;
  private readonly rows: number;
  private readonly groups: Cue[];
  private layouts = new Map<number, BoardLayout>();

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
  ) {
    const upright = W < H;
    this.cols = upright ? 10 : W === H ? 14 : 20;
    this.rows = upright ? 6 : W === H ? 5 : 3;
    this.groups = buildCues(words, {
      gap: 0.7,
      maxDuration: 5,
      maxChars: Math.floor(this.cols * this.rows * 0.55),
      maxWords: upright ? 5 : 6,
    });
  }

  private layoutOf(gi: number): BoardLayout {
    const hit = this.layouts.get(gi);
    if (hit) return hit;
    const { cols, rows } = this;
    const chars: string[] = new Array(cols * rows).fill(" ");
    const word = new Int16Array(cols * rows).fill(-1);
    const lines: { ch: string; w: number }[][] = [];
    let line: { ch: string; w: number }[] = [];
    this.groups[gi].words.forEach((wd, wi) => {
      const text = upperWord(wd.text, this.lang);
      let glyphs = [...text];
      while (glyphs.length) {
        const need = glyphs.length + (line.length ? 1 : 0);
        if (line.length && line.length + need > cols) {
          lines.push(line);
          line = [];
          continue;
        }
        if (line.length) line.push({ ch: " ", w: -1 });
        const take = glyphs.slice(0, cols - line.length);
        glyphs = glyphs.slice(take.length);
        line.push(...take.map((ch) => ({ ch, w: wi })));
        if (glyphs.length) {
          lines.push(line);
          line = [];
        }
      }
    });
    if (line.length) lines.push(line);
    const shown = lines.slice(0, rows);
    const top = Math.floor((rows - shown.length) / 2);
    shown.forEach((ln, r) => {
      const left = Math.floor((cols - ln.length) / 2);
      ln.forEach((c, k) => {
        const i = (top + r) * cols + left + k;
        chars[i] = c.ch;
        word[i] = c.w;
      });
    });
    const layout = { chars, word };
    this.layouts.set(gi, layout);
    return layout;
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    t: number,
    punch: number,
    fontId: FontId,
    backdrop: KineticBackdrop,
    loud: Set<Word>,
  ) {
    const { W, H, cols, rows, groups: gs } = this;
    const flipStart = (i: number) =>
      gs[i].start - Math.min(BOARD_LEAD, i > 0 ? gs[i].start - gs[i - 1].end : BOARD_LEAD);
    let gi = -1;
    for (let lo = 0, hi = gs.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (flipStart(mid) <= t) {
        gi = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }

    const all = rows + 1;
    let cellW = (W * 0.9) / (cols + (cols - 1) * 0.08);
    let cellH = cellW * 1.38;
    const fitH = (H * 0.86) / (all + (all - 1) * 0.08 * (cellW / cellH) + 0.35);
    if (cellH > fitH) {
      cellW *= fitH / cellH;
      cellH = fitH;
    }
    const gap = cellW * 0.08;
    const headGap = cellH * 0.35;
    const boardW = cols * cellW + (cols - 1) * gap;
    const boardH = all * cellH + (all - 1) * gap + headGap;
    const x0 = (W - boardW) / 2;
    const y0 = (H - boardH) / 2;
    const cellX = (c: number) => x0 + c * (cellW + gap);
    const cellY = (r: number) => y0 + r * (cellH + gap) + (r > 0 ? headGap : 0);

    const glass = backdrop !== "stage";
    const pad = gap * 3;
    ctx.save();
    ctx.fillStyle = withAlpha(pal.bg, glass ? 0.18 : 0.9);
    ctx.strokeStyle = pal.muted;
    ctx.lineWidth = Math.max(1, cellW * 0.02);
    ctx.beginPath();
    ctx.roundRect(x0 - pad, y0 - pad, boardW + pad * 2, boardH + pad * 2, pad);
    ctx.fill();
    ctx.stroke();

    const font = fontById(fontId);
    ctx.font = `${font.weight} ${Math.round(cellH * 0.62)}px ${captionStack(font.id)}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const capH = ctx.measureText("H").actualBoundingBoxAscent || cellH * 0.45;
    const radius = cellW * 0.1;

    const half = (ch: string, color: string, x: number, y: number, which: 0 | 1, sy: number, shade: number, turning = false) => {
      const mid = y + cellH / 2;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, which ? mid : y, cellW, cellH / 2);
      ctx.clip();
      ctx.translate(0, mid);
      ctx.scale(1, sy);
      ctx.translate(0, -mid);
      ctx.fillStyle = glass ? withAlpha(pal.bgGlow, turning ? 0.92 : ch === " " ? 0.12 : 0.62) : pal.bgGlow;
      ctx.beginPath();
      ctx.roundRect(x, y, cellW, cellH, radius);
      ctx.fill();
      if (ch !== " ") {
        ctx.fillStyle = color;
        ctx.fillText(ch, x + cellW / 2, mid + capH / 2);
      }
      const dark = shade + (which ? 0.1 : 0);
      if (dark > 0) {
        ctx.fillStyle = `rgba(0, 0, 0, ${Math.min(0.7, dark)})`;
        ctx.fillRect(x, y, cellW, cellH);
      }
      ctx.restore();
    };

    const cell = (chain: string[], colors: [string, string], x: number, y: number, at: number) => {
      const e = (t - at) / FLAP_TIME;
      const last = chain.length - 1;
      const colorOf = (j: number) => (j === last ? colors[1] : j === 0 ? colors[0] : pal.text);
      if (e <= 0 || e >= last) {
        const j = e <= 0 ? 0 : last;
        half(chain[j], colorOf(j), x, y, 0, 1, 0);
        half(chain[j], colorOf(j), x, y, 1, 1, 0);
      } else {
        const j = Math.floor(e);
        const p = e - j;
        const a = chain[j];
        const b = chain[j + 1];
        half(b, colorOf(j + 1), x, y, 0, 1, 0);
        half(a, colorOf(j), x, y, 1, 1, 0);
        const c = Math.cos(p * Math.PI);
        if (p < 0.5) half(a, colorOf(j), x, y, 0, c, 0.5 * (1 - c), true);
        else half(b, colorOf(j + 1), x, y, 1, -c, 0.4 * (1 + c), true);
      }
      ctx.fillStyle = glass ? withAlpha(pal.bg, 0.45) : pal.bg;
      ctx.fillRect(x, y + cellH / 2 - Math.max(1, cellH * 0.012), cellW, Math.max(2, cellH * 0.024));
    };

    const clock = (s: number) => {
      const v = Math.max(0, Math.floor(s));
      return `${String(Math.floor(v / 60) % 100).padStart(2, "0")}:${String(v % 60).padStart(2, "0")}`;
    };
    const now = clock(t);
    const before = clock(t - 1);
    const sec = Math.max(0, Math.floor(t));
    for (let c = 0; c < cols; c++) {
      const ci = c - (cols - now.length);
      if (ci < 0) {
        cell([" "], [pal.text, pal.text], cellX(c), cellY(0), 0);
        continue;
      }
      cell(flapChain(before[ci], now[ci]), [pal.muted, pal.muted], cellX(c), cellY(0), sec + ci * FLAP_STAGGER);
    }

    const lampR = cellW * 0.16;
    ctx.save();
    ctx.globalAlpha = 0.35 + 0.65 * punch;
    ctx.fillStyle = pal.accent;
    ctx.shadowColor = pal.accent;
    ctx.shadowBlur = lampR * 3 * punch;
    ctx.beginPath();
    ctx.arc(cellX(0) + cellW / 2, cellY(0) + cellH / 2, lampR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const cur = gi >= 0 ? this.layoutOf(gi) : null;
    const prev = gi > 0 ? this.layoutOf(gi - 1) : null;
    const g = gi >= 0 ? gs[gi] : null;
    const prevCleared = !!g && gi > 0 && g.start - gs[gi - 1].end > BOARD_CLEAR;
    const next = gi + 1 < gs.length ? gs[gi + 1] : null;
    const clearAt = g && (!next || next.start - g.end > BOARD_CLEAR) ? g.end + BOARD_CLEAR : Infinity;
    let active = -1;
    if (g) for (let i = 0; i < g.words.length && g.words[i].start <= t; i++) active = i;
    const flipAt = gi >= 0 ? flipStart(gi) : 0;
    const colorFor = (layout: BoardLayout | null, gIdx: number, i: number, isCurrent: boolean) => {
      const w = layout ? layout.word[i] : -1;
      if (w < 0) return pal.text;
      const wd = gs[gIdx].words[w];
      return (isCurrent && w === active) || loud.has(wd) ? pal.accent : pal.text;
    };

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const x = cellX(c);
        const y = cellY(r + 1);
        if (!cur || !g) {
          cell([" "], [pal.text, pal.text], x, y, 0);
          continue;
        }
        const old = prev && !prevCleared ? prev.chars[i] : " ";
        const oldColor = prev && !prevCleared ? colorFor(prev, gi - 1, i, false) : pal.text;
        const lag = c * FLAP_STAGGER;
        if (t >= clearAt + lag) {
          cell(flapChain(cur.chars[i], " "), [colorFor(cur, gi, i, false), pal.text], x, y, clearAt + lag);
        } else {
          cell(flapChain(old, cur.chars[i]), [oldColor, colorFor(cur, gi, i, true)], x, y, flipAt + lag);
        }
      }
    }
    ctx.restore();
  }

  destroy() {
    this.layouts.clear();
  }
}
