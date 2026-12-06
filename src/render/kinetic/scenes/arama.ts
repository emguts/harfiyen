import { captionStack, captionWeight, fontById, type CaptionFont, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, cueText, type Cue } from "../../../lib/cues";
import { easeOutCubic, upperWord, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** Seconds the dropdown takes to slide up when the next line is picked. */
const SLIDE = 0.38;
/** Seconds the input takes to grow to a second row. */
const GROW = 0.22;
/** Suggestion rows always shown under the input. */
const ROWS = 3;
/** Caret blink period while the input waits. */
const BLINK = 1.06;
/** Smallest the input text shrinks to fit a long line on two rows. */
const MIN_FIT = 0.55;

/** The colours of one theme of the search card. */
interface Theme {
  stage: string;
  card: string;
  cardSeeThrough: string;
  border: string;
  divider: string;
  shadow: string;
  text: string;
  /** Normal (typed-looking) part of a suggestion. */
  suggestSoft: string;
  /** Completion (bold) part of a suggestion. */
  suggestStrong: string;
  history: string;
  caret: string;
  icon: string;
  pill: string;
}

const DARK: Theme = {
  stage: "#101114",
  card: "#202124",
  cardSeeThrough: "rgba(32, 33, 36, 0.90)",
  border: "rgba(255, 255, 255, 0.09)",
  divider: "rgba(255, 255, 255, 0.10)",
  shadow: "rgba(0, 0, 0, 0.55)",
  text: "#FFFFFF",
  suggestSoft: "#BDC1C6",
  suggestStrong: "#E8EAED",
  history: "#9AA0A6",
  caret: "#8AB4F8",
  icon: "#9AA0A6",
  pill: "rgba(138, 180, 248, 0.11)",
};

const LIGHT: Theme = {
  stage: "#F6F7F9",
  card: "#FFFFFF",
  cardSeeThrough: "rgba(255, 255, 255, 0.93)",
  border: "rgba(0, 0, 0, 0.08)",
  divider: "rgba(0, 0, 0, 0.09)",
  shadow: "rgba(32, 33, 36, 0.20)",
  text: "#202124",
  suggestSoft: "#5F6368",
  suggestStrong: "#202124",
  history: "#70757A",
  caret: "#1A73E8",
  icon: "#70757A",
  pill: "rgba(26, 115, 232, 0.07)",
};

/** A cue laid out in the input: words placed on one or two rows, at a fitted size. */
interface QueryLayout {
  texts: string[];
  /** Row of each word. */
  row: number[];
  /** Left edge of each word within its row. */
  x: number[];
  rows: number;
  /** Font scale that keeps the line on at most two rows. */
  scale: number;
  /** When the second row starts being typed (Infinity on one row). */
  secondRowAt: number;
}

interface Suggestion {
  kind: "up" | "hist";
  words: string[];
}

/**
 * "Arama": a search bar. Each line is typed into the input live, letter by letter with its
 * words, while the lines to come wait below as autocomplete suggestions; picking the next
 * one slides the list up. Past the last line (or in a tiny preview) the list is filled with
 * recent searches, so the card always looks whole.
 */
export class AramaScene {
  private cues: Cue[];
  private layouts = new Map<number, QueryLayout>();
  private layoutKey = "";

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
  ) {
    this.cues = buildCues(words, { gap: 0.9, maxDuration: 6, maxChars: 40 });
  }

  draw(ctx: OffscreenCanvasRenderingContext2D, pal: KineticPalette, fontId: FontId, backdrop: KineticBackdrop, t: number) {
    const { W, H } = this;
    const cues = this.cues;
    if (!cues.length) return;
    const th = pal.id === "krem" ? LIGHT : DARK;
    const font = fontById(fontId);
    const caps = !!font.capsOnly;
    const short = Math.min(W, H);
    const portrait = H > W;

    // Sizes, all from the short side.
    const px = Math.round(short * (portrait ? 0.05 : 0.046));
    const sPx = Math.round(px * 0.82);
    const cardW = Math.round(W * (portrait ? 0.88 : 0.68));
    const padX = px * 0.95;
    const iconR = px * 0.36;
    const textLeft = padX + iconR * 2 + px * 0.75;
    const clearW = px * 1.5;
    const textMaxW = cardW - textLeft - clearW - padX * 0.6;
    const inputBase = px * 2.7;
    const lineH = px * 1.28;
    const rowH = sPx * 2.15;
    const listTop = px * 0.3;
    const listBottom = px * 0.55;
    const radius = px * 1.05;

    const wNormal = captionWeight(font, 420);
    const wStrong = captionWeight(font, 640);
    const inputFont = (s: number) => `${captionWeight(font, 480)} ${px * s}px ${captionStack(font.id)}`;

    const key = `${font.id}|${px}|${textMaxW}`;
    if (key !== this.layoutKey) {
      this.layouts.clear();
      this.layoutKey = key;
    }

    // The line being typed: the last one started (-1 before the first).
    let a = -1;
    for (let lo = 0, hi = cues.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const p = a >= 0 ? easeOutCubic((t - cues[a].start) / SLIDE) : 1;
    const cur = a >= 0 ? this.layout(ctx, a, inputFont, textMaxW, caps) : null;
    const prev = a >= 1 ? this.layout(ctx, a - 1, inputFont, textMaxW, caps) : null;

    // The input grows as its second row starts and settles back when a one-row line follows.
    const grow = cur && cur.rows > 1 ? easeOutCubic((t - cur.secondRowAt) / GROW) : 0;
    const shrink = prev && prev.rows > 1 ? 1 - p : 0;
    const inputH = inputBase + lineH * Math.max(grow, shrink);
    const listH = listTop + rowH * ROWS + listBottom;
    const nominalH = inputBase + listH;
    const cardH = inputH + listH;
    const cx = Math.round((W - cardW) / 2);
    // Centred on the one-row card, so a second row grows downward and nothing jumps.
    const cy = Math.round((H - nominalH) / 2 - lineH * 0.35);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.filter = "none";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";

    if (backdrop === "stage") {
      ctx.fillStyle = th.stage;
      ctx.fillRect(0, 0, W, H);
    }

    // The card, with its soft shadow and hairline.
    ctx.save();
    ctx.shadowColor = th.shadow;
    ctx.shadowBlur = Math.min(28, short * 0.06);
    ctx.shadowOffsetY = short * 0.014;
    ctx.fillStyle = backdrop === "stage" ? th.card : th.cardSeeThrough;
    ctx.beginPath();
    ctx.roundRect(cx, cy, cardW, cardH, radius);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = th.border;
    ctx.lineWidth = Math.max(1, short / 1080);
    ctx.beginPath();
    ctx.roundRect(cx + 0.5, cy + 0.5, cardW - 1, cardH - 1, radius);
    ctx.stroke();

    // Input row: magnifier, typed text, caret, clear glyph.
    const firstRowY = cy + inputBase / 2;
    drawMagnifier(ctx, cx + padX + iconR, firstRowY, iconR, th.icon, Math.max(1.5, px * 0.085));

    let caretX = cx + textLeft;
    let caretY = firstRowY;
    let caretH = px * 1.05;
    let typing = false;
    let typedAny = false;
    let lastKey = a >= 0 ? cues[a].start : 0;
    if (cur && a >= 0) {
      const cue = cues[a];
      const s = cur.scale;
      ctx.font = inputFont(s);
      ctx.fillStyle = th.text;
      const rowY = (r: number) => firstRowY + (cur.rows > 1 ? r * lineH : 0);
      caretH = px * s * 1.05;
      cue.words.forEach((w, k) => {
        if (t < w.start) return;
        const text = cur.texts[k];
        const n = typedChars(w, text, t);
        if (n <= 0) return;
        const part = text.slice(0, n);
        const x = cx + textLeft + cur.x[k];
        const y = rowY(cur.row[k]);
        // A second row appears with the input that holds it.
        ctx.save();
        if (cur.row[k] > 0) ctx.globalAlpha = Math.max(0, Math.min(1, grow * 1.6));
        ctx.fillText(part, x, y);
        ctx.restore();
        typedAny = true;
        caretX = x + ctx.measureText(part).width + px * 0.06;
        caretY = y;
        if (n < text.length) typing = true;
        lastKey = Math.max(lastKey, w.start + typeDuration(w, text) * (n / text.length));
      });
      if (t < cue.end) typing = typing || t - lastKey < 0.25;
    }

    // Clear glyph while there is text.
    if (typedAny) {
      ctx.save();
      ctx.globalAlpha = a >= 0 ? Math.min(1, (t - cues[a].start) / 0.15) : 1;
      drawClear(ctx, cx + cardW - padX - px * 0.35, firstRowY, px * 0.3, th.icon, Math.max(1.5, px * 0.08));
      ctx.restore();
    }

    // Caret: solid while typing, a soft blink while waiting.
    const since = typing ? 0 : Math.max(0, t - lastKey);
    const phase = (since % BLINK) / BLINK;
    const caretA = typing ? 1 : phase < 0.5 ? 1 : Math.max(0, 1 - Math.min(1, (phase - 0.5) * 8)) + Math.max(0, (phase - 0.94) * 16);
    if (caretA > 0.02) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, caretA);
      ctx.fillStyle = th.caret;
      const cw = Math.max(2, px * 0.075);
      ctx.fillRect(Math.round(caretX), caretY - caretH / 2, cw, caretH);
      ctx.restore();
    }

    // Divider.
    const listY = cy + inputH;
    ctx.fillStyle = th.divider;
    ctx.fillRect(cx + padX * 0.7, Math.round(listY), cardW - padX * 1.4, Math.max(1, short / 1080));

    // Suggestions.
    const rowsTop = listY + listTop;
    const slotY = (slot: number) => rowsTop + slot * rowH + rowH / 2;
    const list = this.suggestions(a);
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx, rowsTop - 1, cardW, rowH * ROWS + 2);
    ctx.clip();

    // Pill on the first row while it holds the next line.
    if (list[0]?.kind === "up") {
      ctx.fillStyle = th.pill;
      ctx.beginPath();
      const pillInset = px * 0.35;
      ctx.roundRect(cx + pillInset, slotY(0) - rowH / 2 + rowH * 0.06, cardW - pillInset * 2, rowH * 0.88, rowH * 0.3);
      ctx.fill();
    }

    const sugLeft = cx + textLeft;
    const sugMaxW = cardW - textLeft - padX;
    const rowStyle = (i: number) => (i === 0 ? 1 : i === 1 ? 0.76 : 0.56);
    const drawRow = (sug: Suggestion, slot: number, alpha: number, styleIdx: number) => {
      if (alpha <= 0.01) return;
      const y = slotY(slot);
      ctx.save();
      ctx.globalAlpha = alpha * rowStyle(styleIdx) * (sug.kind === "hist" ? 0.85 : 1);
      if (sug.kind === "hist") drawClock(ctx, cx + padX + iconR, y, iconR * 0.82, th.icon, Math.max(1.2, sPx * 0.08));
      else drawMagnifier(ctx, cx + padX + iconR, y, iconR * 0.78, th.icon, Math.max(1.2, sPx * 0.085));
      drawSuggestText(ctx, sug, sugLeft, y, sugMaxW, sPx, font, wNormal, wStrong, th, styleIdx === 0 && sug.kind === "up", caps, this.lang);
      ctx.restore();
    };

    if (p < 1 && a >= 0) {
      // The picked line leaves the list upward, into the input.
      drawRow({ kind: "up", words: cues[a].words.map((w) => w.text) }, -p, 1 - p, 0);
    }
    list.forEach((sug, i) => {
      const slot = i + (1 - p);
      const alpha = i === ROWS - 1 ? p : 1;
      // Style eases between the slot it leaves and the one it takes.
      drawRow(sug, slot, alpha, p < 0.5 ? Math.min(ROWS - 1, i + 1) : i);
    });
    ctx.restore();

    ctx.restore();
  }

  /** The rows under the input while line `a` is typed: the lines to come, then recent ones. */
  private suggestions(a: number): Suggestion[] {
    const cues = this.cues;
    const out: Suggestion[] = [];
    const seen = new Set<string>();
    const push = (kind: Suggestion["kind"], words: string[]) => {
      const k = words.join(" ").toLocaleLowerCase(this.lang);
      if (!k || seen.has(k) || out.length >= ROWS) return;
      seen.add(k);
      out.push({ kind, words });
    };
    if (a >= 0) seen.add(cueText(cues[a]).toLocaleLowerCase(this.lang));
    for (let i = a + 1; i <= a + ROWS && i < cues.length; i++) push("up", cues[i].words.map((w) => w.text));
    for (let i = a - 1; i >= 0 && out.length < ROWS; i--) push("hist", cues[i].words.map((w) => w.text));
    if (out.length < ROWS) {
      // A tiny text (the style preview): phrases from its own words.
      const all = cues.flatMap((c) => c.words.map((w) => w.text));
      const phrases: string[][] = [];
      for (let len = Math.min(3, all.length - 1); len >= 1 && phrases.length < ROWS * 3; len--) {
        for (let s = 0; s + len <= all.length; s++) phrases.push(all.slice(s, s + len));
      }
      phrases.sort((x, y) => y.length - x.length);
      // Mix the order so the rows do not read as one sentence cut up.
      const picked = [phrases.filter((_, i) => i % 2 === 1), phrases.filter((_, i) => i % 2 === 0)].flat();
      for (const ph of picked) {
        if (out.length >= ROWS) break;
        push("hist", ph);
      }
    }
    return out;
  }

  /** Cue `i` placed in the input, cached per font and size. */
  private layout(
    ctx: OffscreenCanvasRenderingContext2D,
    i: number,
    inputFont: (s: number) => string,
    maxW: number,
    caps: boolean,
  ): QueryLayout {
    const hit = this.layouts.get(i);
    if (hit) return hit;
    const cue = this.cues[i];
    const texts = cue.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text));
    let scale = 1;
    let lines: number[][];
    let widths: number[];
    let space: number;
    for (;;) {
      ctx.font = inputFont(scale);
      space = ctx.measureText(" ").width;
      widths = texts.map((tx) => ctx.measureText(tx).width);
      lines = wrapWords(widths, space, maxW);
      const widest = Math.max(...widths);
      if ((lines.length <= 2 && widest <= maxW) || scale <= MIN_FIT) break;
      scale = Math.max(MIN_FIT, scale * 0.92);
    }
    // Past the smallest size (very rare): keep everything on two rows, as even as it goes.
    if (lines.length > 2) {
      const half = Math.ceil(texts.length / 2);
      lines = [texts.slice(0, half).map((_, k) => k), texts.slice(half).map((_, k) => k + half)];
    }
    const row: number[] = [];
    const x: number[] = [];
    lines.forEach((ln, r) => {
      let cx = 0;
      ln.forEach((k) => {
        row[k] = r;
        x[k] = cx;
        cx += widths[k] + space;
      });
    });
    const second = lines[1]?.[0];
    const out: QueryLayout = {
      texts,
      row,
      x,
      rows: lines.length,
      scale,
      secondRowAt: second !== undefined ? cue.words[second].start : Infinity,
    };
    this.layouts.set(i, out);
    return out;
  }

  destroy() {
    this.cues = [];
    this.layouts.clear();
  }
}

/** How long a word takes to type: its own time, but a held word is not dragged out letter by letter. */
function typeDuration(w: Word, text: string): number {
  return Math.max(0.06, Math.min(w.end - w.start, 0.06 * text.length + 0.22));
}

/** Letters of a word typed by `t`. */
function typedChars(w: Word, text: string, t: number): number {
  if (t < w.start) return 0;
  const chars = Array.from(text);
  const f = Math.min(1, (t - w.start) / typeDuration(w, text));
  const n = Math.max(1, Math.ceil(f * chars.length));
  // In UTF-16 units, so slicing never splits a letter.
  return chars.slice(0, n).join("").length;
}

/** A suggestion: its first word or two soft, the completion stronger; cut with an ellipsis if wide. */
function drawSuggestText(
  ctx: OffscreenCanvasRenderingContext2D,
  sug: Suggestion,
  x: number,
  y: number,
  maxW: number,
  px: number,
  font: CaptionFont,
  wNormal: number,
  wStrong: number,
  th: Theme,
  first: boolean,
  caps: boolean,
  lang: string,
) {
  const words = sug.words.map((w) => (caps ? upperWord(w, lang) : w));
  const soft = sug.kind === "hist" ? words.length : words.length <= 1 ? 0 : words.length <= 3 ? 1 : 2;
  const fontSoft = `${wNormal} ${px}px ${captionStack(font.id)}`;
  const fontStrong = `${wStrong} ${px}px ${captionStack(font.id)}`;
  ctx.font = fontSoft;
  const ell = "…";
  const ellW = ctx.measureText(ell).width;
  let cx = x;
  for (let k = 0; k < words.length; k++) {
    const isSoft = k < soft;
    ctx.font = isSoft ? fontSoft : fontStrong;
    ctx.fillStyle = sug.kind === "hist" ? th.history : isSoft ? th.suggestSoft : th.suggestStrong;
    if (first && !isSoft) ctx.fillStyle = th.suggestStrong;
    const text = (k ? " " : "") + words[k];
    const w = ctx.measureText(text).width;
    if (cx + w > x + maxW) {
      // Fit as much of this word as goes, then the ellipsis.
      let cut = text;
      while (cut.length > 1 && cx + ctx.measureText(cut).width + ellW > x + maxW) cut = cut.slice(0, -1);
      ctx.fillText(cut.trimEnd() + ell, cx, y);
      return;
    }
    ctx.fillText(text, cx, y);
    cx += w;
  }
}

function drawMagnifier(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, r: number, color: string, lw: number) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  const lr = r * 0.62;
  const lx = x - r * 0.18;
  const ly = y - r * 0.18;
  ctx.beginPath();
  ctx.arc(lx, ly, lr, 0, Math.PI * 2);
  ctx.stroke();
  const d = Math.SQRT1_2;
  ctx.beginPath();
  ctx.moveTo(lx + lr * d, ly + lr * d);
  ctx.lineTo(x + r * 0.85, y + r * 0.85);
  ctx.stroke();
  ctx.restore();
}

function drawClock(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, r: number, color: string, lw: number) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x, y - r * 0.55);
  ctx.lineTo(x, y);
  ctx.lineTo(x + r * 0.4, y + r * 0.28);
  ctx.stroke();
  ctx.restore();
}

function drawClear(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, r: number, color: string, lw: number) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x - r, y - r);
  ctx.lineTo(x + r, y + r);
  ctx.moveTo(x + r, y - r);
  ctx.lineTo(x - r, y + r);
  ctx.stroke();
  ctx.restore();
}
