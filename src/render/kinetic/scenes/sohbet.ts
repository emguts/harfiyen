import { captionStack, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues } from "../../../lib/cues";
import { easeInOutCubic, easeOutBack, easeOutCubic, UI_FONT_STACK, upperWord, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** "blue": every line is a sent blue bubble; "alternate": sent and received take turns. */
export type SohbetMode = "blue" | "alternate";

/** A bubble pops in this long before its first word. */
const POP_LEAD = 0.08;
/** How long the pop-in spring lasts. */
const POP_TIME = 0.36;
/** How long the conversation takes to scroll up to a new bubble. */
const SCROLL_TIME = 0.42;
/** A pause at least this long before a bubble shows the typing dots... */
const TYPING_MIN_GAP = 0.8;
/** ...for this long before it pops in. */
const TYPING_LEAD = 0.7;
/** How long a read receipt takes to come or go. */
const RECEIPT_FADE = 0.3;

const META_GRAY = "#8E8E93";

type BubbleKind = "gray" | "blue" | "green" | "purple";

/** Bubble kinds by speaker number, cycling: who speaks first is received (left), the second sent (right). */
const SPEAKER_KINDS: BubbleKind[] = ["gray", "blue", "green", "purple"];

interface Bubble {
  start: number;
  end: number;
  words: Word[];
  side: "left" | "right";
  kind: BubbleKind;
  /** The speaker's name above the first bubble of their turn (multi-speaker only). */
  name: string | null;
}

/** A bubble measured with the canvas: its rows of words and where it sits in the conversation. */
interface BubbleLayout {
  /** Word indices per row, and each word's x from the text's left edge. */
  rows: number[][];
  wordX: number[];
  texts: string[];
  /** Bubble box size (without the tail). */
  w: number;
  h: number;
  /** Top of the bubble in the conversation, before any receipt pushes it down. */
  top: number;
}

interface Layout {
  key: string;
  px: number;
  padX: number;
  padY: number;
  lineH: number;
  radius: number;
  colLeft: number;
  colRight: number;
  metaPx: number;
  /** Height a read receipt adds below its bubble while it shows. */
  receiptH: number;
  bubbles: BubbleLayout[];
}

interface Colors {
  dark: boolean;
  fill: Record<BubbleKind, [string, string]>;
  text: Record<BubbleKind, string>;
  dim: Record<BubbleKind, string>;
  typingDot: string;
}

const DARK: Colors = {
  dark: true,
  fill: {
    blue: ["#1B8CFF", "#0A84FF"],
    gray: ["#262629", "#262629"],
    green: ["#3FD462", "#30D158"],
    purple: ["#B65FE3", "#AF52DE"],
  },
  text: { blue: "#FFFFFF", gray: "#FFFFFF", green: "#FFFFFF", purple: "#FFFFFF" },
  dim: {
    blue: "rgba(255,255,255,0.42)",
    gray: "rgba(255,255,255,0.42)",
    green: "rgba(255,255,255,0.42)",
    purple: "rgba(255,255,255,0.42)",
  },
  typingDot: "#8E8E93",
};

const LIGHT: Colors = {
  dark: false,
  fill: {
    blue: ["#1A88FF", "#007AFF"],
    gray: ["#E9E9EB", "#E9E9EB"],
    green: ["#3FD462", "#30D158"],
    purple: ["#B65FE3", "#AF52DE"],
  },
  text: { blue: "#FFFFFF", gray: "#000000", green: "#FFFFFF", purple: "#FFFFFF" },
  dim: {
    blue: "rgba(255,255,255,0.42)",
    gray: "rgba(0,0,0,0.36)",
    green: "rgba(255,255,255,0.42)",
    purple: "rgba(255,255,255,0.42)",
  },
  typingDot: "#8E8E93",
};

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

const mmss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * One rounded bubble and its tail as a single path, the tail at the bottom right of a box from
 * (0, 0) to (w, h). Mirror the transform for a left bubble. No cut-out circle, so it stays clean
 * over the picture or the aura.
 */
function bubblePath(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number, r: number, tail: boolean) {
  const rr = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(rr, 0);
  ctx.lineTo(w - rr, 0);
  ctx.arc(w - rr, rr, rr, -Math.PI / 2, 0);
  if (tail) {
    const tw = rr * 0.42;
    // Down the right edge, out to the tip, and the scooped underside back into the bottom edge.
    ctx.lineTo(w, h - rr * 0.95);
    ctx.bezierCurveTo(w, h - rr * 0.3, w + tw * 0.35, h - rr * 0.04, w + tw, h);
    ctx.bezierCurveTo(w + tw * 0.25, h + rr * 0.04, w - rr * 0.18, h - rr * 0.14, w - rr * 0.52, h - rr * 0.07);
    ctx.quadraticCurveTo(w - rr * 0.72, h, w - rr * 1.05, h);
  } else {
    ctx.lineTo(w, h - rr);
    ctx.arc(w - rr, h - rr, rr, 0, Math.PI / 2);
  }
  ctx.lineTo(rr, h);
  ctx.arc(rr, h - rr, rr, Math.PI / 2, Math.PI);
  ctx.lineTo(0, rr);
  ctx.arc(rr, rr, rr, Math.PI, Math.PI * 1.5);
  ctx.closePath();
}

/**
 * "Sohbet": the words as an Apple Messages conversation. Each line is a bubble that springs in
 * and lights up word by word as it is said, while the conversation scrolls up so the newest
 * bubble sits in the lower middle. A song is a run of blue sent texts (or, in "alternate", a
 * back and forth); told-apart speakers each get their own side and colour, with their name
 * above each turn. Typing dots fill the longer pauses, and "Read" sits under the latest sent
 * bubble. Everything is a function of t.
 */
export class SohbetScene {
  private bubbles: Bubble[];
  private layout: Layout | null = null;
  private readonly read: string;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
    speakers: string[] | null = null,
    mode: SohbetMode = "blue",
  ) {
    this.read = lang.startsWith("tr") ? "Okundu" : "Read";
    const distinct = new Set<number>();
    for (const w of words) if (w.speaker !== undefined) distinct.add(w.speaker);
    const multi = !!speakers && speakers.length > 1 && distinct.size >= 2;

    // Short lines, so a bubble stays within about three quarters of the column.
    const portrait = H > W;
    const groups = buildCues(words, { gap: 0.9, maxDuration: 6, maxChars: portrait ? 34 : 44 });

    if (groups.length === 1 && words.length >= 4 && W <= 560) {
      // The style picker's card: one sample line, told as a two-bubble exchange.
      const a = groups[0].words.slice(0, 2);
      const b = groups[0].words.slice(2);
      this.bubbles = [
        { start: a[0].start, end: a[a.length - 1].end, words: a, side: "left", kind: "gray", name: null },
        { start: b[0].start, end: b[b.length - 1].end, words: b, side: "right", kind: "blue", name: null },
      ];
      return;
    }

    let prevSpeaker = -1;
    this.bubbles = groups.map((g, i) => {
      if (multi) {
        const s = g.words[0].speaker ?? 0;
        const kind = SPEAKER_KINDS[s % SPEAKER_KINDS.length];
        const name = s !== prevSpeaker ? (speakers?.[s] ?? null) : null;
        prevSpeaker = s;
        return { start: g.start, end: g.end, words: g.words, side: kind === "gray" || kind === "green" ? "left" : "right", kind, name };
      }
      const sent = mode === "blue" || i % 2 === 0;
      return { start: g.start, end: g.end, words: g.words, side: sent ? "right" : "left", kind: sent ? "blue" : "gray", name: null };
    });
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    fontId: FontId,
    backdrop: KineticBackdrop,
    t: number,
    energy: number,
  ): void {
    void energy;
    const { W, H } = this;
    const colors = pal.id === "krem" ? LIGHT : DARK;
    const picture = backdrop !== "stage";

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!picture) {
      ctx.fillStyle = colors.dark ? "#000000" : "#FFFFFF";
      ctx.fillRect(0, 0, W, H);
    }

    const bs = this.bubbles;
    if (!bs.length) {
      ctx.restore();
      return;
    }
    const font = fontById(fontId);
    const fontCss = (px: number) => `${font.weight} ${px}px ${captionStack(font.id)}`;
    const metaCss = (px: number) => `500 ${px}px ${UI_FONT_STACK}`;
    const L = this.layoutFor(ctx, font.id, fontCss, !!font.capsOnly);
    ctx.textBaseline = "alphabetic";
    ctx.lineJoin = "round";

    // The newest bubble that has popped in, and the one after it.
    let a = -1;
    for (let lo = 0, hi = bs.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (bs[mid].start - POP_LEAD <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const next = a + 1 < bs.length ? a + 1 : -1;

    // "Read" under the latest finished sent bubble; the one before it gives way as it comes.
    let r1 = -1;
    for (let i = a; i >= 0; i--) {
      if (bs[i].kind === "blue" && bs[i].end <= t) {
        r1 = i;
        break;
      }
    }
    let r0 = -1;
    if (r1 > 0) {
      for (let i = r1 - 1; i >= 0; i--) {
        if (bs[i].kind === "blue") {
          r0 = i;
          break;
        }
      }
    }
    const vis1 = r1 >= 0 ? clamp01((t - bs[r1].end) / RECEIPT_FADE) : 0;
    const vis0 = r0 >= 0 && r1 >= 0 ? clamp01((t - bs[r0].end) / RECEIPT_FADE) * (1 - clamp01((t - bs[r1].end) / RECEIPT_FADE)) : 0;
    const pushOf = (i: number) => (r0 >= 0 && r0 < i ? L.receiptH * vis0 : 0) + (r1 >= 0 && r1 < i ? L.receiptH * vis1 : 0);
    const topOf = (i: number) => L.bubbles[i].top + pushOf(i);
    const bottomOf = (i: number) => topOf(i) + L.bubbles[i].h;

    // Scroll so the newest bubble's bottom sits in the lower middle.
    const anchorY = H * (H > W ? 0.66 : 0.7);
    let scroll: number;
    if (a < 0) scroll = topOf(0) - L.px * 0.4;
    else {
      const from = a > 0 ? bottomOf(a - 1) : topOf(0) - L.px * 0.4;
      scroll = from + (bottomOf(a) - from) * easeInOutCubic((t - (bs[a].start - POP_LEAD)) / SCROLL_TIME);
    }
    const y0 = anchorY - scroll;

    // Older bubbles fade out under the timestamp.
    const topSafe = H * 0.11;
    const fadeLen = H * 0.16;
    const shadow = (on: boolean) => {
      if (on && picture) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.3)";
        ctx.shadowBlur = Math.min(24, L.px * 0.5);
        ctx.shadowOffsetY = L.px * 0.1;
      } else {
        ctx.shadowColor = "transparent";
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }
    };
    const metaShadow = () => {
      if (picture) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = L.metaPx * 0.4;
        ctx.shadowOffsetY = 0;
      } else shadow(false);
    };

    // Clip bubbles cleanly below the top timestamp so fading bubbles never overlap the clock.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, topSafe, W, H - topSafe);
    ctx.clip();

    // Draw from the newest back until bubbles are off the top.
    for (let i = a; i >= 0; i--) {
      const b = bs[i];
      const bl = L.bubbles[i];
      const top = y0 + topOf(i);
      const bottom = top + bl.h;
      if (bottom < topSafe - L.px * 2) break;
      if (top > H) continue;
      const fade = clamp01((bottom - topSafe) / fadeLen);
      if (fade <= 0) continue;
      const p = (t - (b.start - POP_LEAD)) / POP_TIME;
      const appear = clamp01(p * 1.8);
      const alpha = fade * easeOutCubic(appear);
      if (alpha <= 0.002) continue;

      const right = b.side === "right";
      const x = right ? L.colRight - bl.w : L.colLeft;
      const lift = (1 - easeOutCubic(p)) * L.px * 0.7;
      const s = p >= 1 ? 1 : 0.94 + 0.06 * easeOutBack(p);
      // The tail only on the last bubble of a run from one side, as Messages does.
      const tail = i === a || bs[i + 1].side !== b.side;

      ctx.save();
      ctx.globalAlpha = alpha;
      // Spring from the tail's corner.
      const ox = right ? x + bl.w : x;
      ctx.translate(ox, bottom + lift);
      ctx.scale(s, s);
      ctx.translate(-ox, -bottom);

      // The name above the first bubble of a turn.
      if (b.name) {
        ctx.font = metaCss(L.metaPx);
        ctx.textAlign = right ? "right" : "left";
        ctx.fillStyle = META_GRAY;
        metaShadow();
        ctx.fillText(b.name, right ? x + bl.w - L.padX : x + L.padX, top - L.metaPx * 0.45);
      }

      // The bubble: one path, mirrored for the left side.
      ctx.save();
      ctx.translate(right ? x : x + bl.w, top);
      if (!right) ctx.scale(-1, 1);
      const [c0, c1] = colors.fill[b.kind];
      if (c0 === c1) ctx.fillStyle = c0;
      else {
        const grad = ctx.createLinearGradient(0, 0, 0, bl.h);
        grad.addColorStop(0, c0);
        grad.addColorStop(1, c1);
        ctx.fillStyle = grad;
      }
      shadow(true);
      bubblePath(ctx, bl.w, bl.h, L.radius, tail);
      ctx.fill();
      ctx.restore();

      // The words: said ones full, the one being said a touch bolder, the rest still to come dimmed.
      shadow(false);
      ctx.font = fontCss(L.px);
      ctx.textAlign = "left";
      const live = i === a;
      const ascent = L.px * 0.74;
      bl.rows.forEach((row, ri) => {
        const baseY = top + L.padY + ri * L.lineH + (L.lineH - L.px) / 2 + ascent;
        for (const wi of row) {
          const w = b.words[wi];
          const said = !live || w.start <= t;
          const text = bl.texts[wi];
          const wx = x + L.padX + bl.wordX[wi];
          ctx.fillStyle = said ? colors.text[b.kind] : colors.dim[b.kind];
          ctx.fillText(text, wx, baseY);
          if (live && w.start <= t && t < w.end) {
            ctx.strokeStyle = colors.text[b.kind];
            ctx.lineWidth = L.px * 0.045;
            ctx.strokeText(text, wx, baseY);
          }
        }
      });

      // "Read" under the latest sent bubble.
      const rv = i === r1 ? vis1 : i === r0 ? vis0 : 0;
      if (rv > 0) {
        ctx.globalAlpha = alpha * rv;
        ctx.font = metaCss(L.metaPx);
        ctx.textAlign = "right";
        ctx.fillStyle = META_GRAY;
        metaShadow();
        ctx.fillText(this.read, L.colRight - L.padX * 0.4, bottom + L.metaPx * 1.15);
      }
      ctx.restore();
    }

    // Typing dots on the coming side, in the run-up to a bubble after a pause.
    if (next >= 0) {
      const nb = bs[next];
      const gapStart = next > 0 ? bs[next - 1].end : 0;
      const showFrom = nb.start - TYPING_LEAD;
      const showTo = nb.start - POP_LEAD;
      if (nb.start - gapStart >= TYPING_MIN_GAP && t >= showFrom && t < showTo) {
        const right = nb.side === "right";
        const h = L.px * 1.5;
        const w = h * 1.9;
        const x = right ? L.colRight - w : L.colLeft;
        const top = y0 + topOf(next);
        const k = (t - showFrom) / 0.25;
        const s = 0.6 + 0.4 * easeOutBack(k);
        const out = clamp01((showTo - t) / 0.06);
        ctx.save();
        ctx.globalAlpha = clamp01(k * 2) * out * clamp01((top + h - topSafe) / fadeLen);
        const ox = right ? x + w : x;
        ctx.translate(ox, top + h);
        ctx.scale(s, s);
        ctx.translate(-ox, -(top + h));
        ctx.save();
        ctx.translate(right ? x : x + w, top);
        if (!right) ctx.scale(-1, 1);
        ctx.fillStyle = colors.fill.gray[0];
        shadow(true);
        bubblePath(ctx, w, h, h / 2, true);
        ctx.fill();
        ctx.restore();
        shadow(false);
        const dot = h * 0.13;
        for (let d = 0; d < 3; d++) {
          const phase = (t * 1.6 - d * 0.18) % 1;
          const pulse = 0.5 + 0.5 * Math.max(0, Math.sin(Math.max(0, phase) * Math.PI * 2));
          ctx.fillStyle = colors.typingDot;
          ctx.save();
          ctx.globalAlpha = ctx.globalAlpha * (0.45 + 0.55 * pulse);
          ctx.beginPath();
          ctx.arc(x + w / 2 + (d - 1) * dot * 2.7, top + h / 2 - pulse * dot * 0.35, dot * (0.9 + 0.12 * pulse), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        ctx.restore();
      }
    }

    ctx.restore();

    // The time, small and centred at the top.
    const stamp = mmss(a >= 0 ? bs[a].start : t);
    ctx.globalAlpha = 1;
    ctx.font = metaCss(L.metaPx);
    ctx.textAlign = "center";
    ctx.fillStyle = META_GRAY;
    metaShadow();
    ctx.fillText(stamp, W / 2, H * 0.065 + L.metaPx * 0.5);
    ctx.restore();
  }

  /** Measures every bubble once per font (the canvas must hold it to measure). */
  private layoutFor(
    ctx: OffscreenCanvasRenderingContext2D,
    id: FontId,
    fontCss: (px: number) => string,
    caps: boolean,
  ): Layout {
    const { W, H } = this;
    const short = Math.min(W, H);
    const portrait = H > W;
    const px = Math.max(11, Math.round(short * (portrait ? 0.05 : 0.052)));
    const key = `${id}|${px}|${caps}`;
    if (this.layout && this.layout.key === key) return this.layout;

    const padX = px * 0.72;
    const padY = px * 0.42;
    const lineH = px * 1.24;
    const radius = px * 1.05;
    const metaPx = Math.max(9, Math.round(px * 0.58));
    // A phone-like column: the full width standing up, narrower lying down.
    const margin = Math.max(px * 0.9, W * 0.06);
    const colW = Math.min(W - margin * 2, portrait ? W : short * 1.3);
    const colLeft = (W - colW) / 2;
    const colRight = colLeft + colW;
    const maxText = colW * 0.75 - padX * 2;

    ctx.save();
    ctx.font = fontCss(px);
    const space = ctx.measureText(" ").width;
    const sameGap = px * 0.26;
    const turnGap = px * 0.7;
    const nameH = metaPx * 1.35;
    let top = 0;
    const bubbles = this.bubbles.map((b, i): BubbleLayout => {
      const texts = b.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text));
      const widths = texts.map((tx) => ctx.measureText(tx).width);
      const rows = wrapWords(widths, space, maxText);
      const wordX: number[] = new Array(texts.length).fill(0);
      let textW = 0;
      for (const row of rows) {
        let x = 0;
        row.forEach((wi, k) => {
          if (k) x += space;
          wordX[wi] = x;
          x += widths[wi];
        });
        textW = Math.max(textW, x);
      }
      const h = rows.length * lineH + padY * 2;
      const w = Math.max(textW + padX * 2, h * 1.1);
      if (i > 0) top += this.bubbles[i - 1].side === b.side && !b.name ? sameGap : turnGap;
      if (b.name) top += nameH;
      const bl = { rows, wordX, texts, w, h, top };
      top += h;
      return bl;
    });
    ctx.restore();

    this.layout = {
      key,
      px,
      padX,
      padY,
      lineH,
      radius,
      colLeft,
      colRight,
      metaPx,
      receiptH: metaPx * 1.45,
      bubbles,
    };
    return this.layout;
  }

  destroy(): void {
    this.bubbles = [];
    this.layout = null;
  }
}
