import { captionStack, captionWeight, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { easeInOutCubic, easeOutCubic, upperWord, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** The note scrolls to a new line over SCROLL seconds, starting LEAD before its first word. */
const LEAD = 0.15;
const SCROLL = 0.45;
/** A line that has been typed dims over this long once the next one starts. */
const DIM = 0.35;
/** The spoken word's highlighter lingers this long after the word ends. */
const LINGER = 0.3;
/** The caret blinks at this rate (Hz) whenever nothing is being typed. */
const BLINK = 1.8;
/** The caret stays solid this long after the last letter, so it does not flicker between words. */
const SOLID = 0.15;
/** Interface text (navigation, date) is set in the system face, as Notes does. */
const UI_STACK = `-apple-system, "SF Pro Text", system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`;

/** The Notes colours of one appearance. */
interface Look {
  surface: string;
  card: string;
  accent: string;
  hairline: string;
  muted: string;
  text: string;
  /** How bright a line stays once typed (the text colour's alpha). */
  past: number;
  caret: string;
  pill: string;
  pillText: string;
}

const DARK: Look = {
  surface: "#1C1C1E",
  card: "rgba(28, 28, 30, 0.86)",
  accent: "#FFD60A",
  hairline: "rgba(255, 255, 255, 0.08)",
  muted: "#8E8E93",
  text: "#F2F2F7",
  past: 0.48,
  caret: "#FFD60A",
  pill: "rgba(255, 214, 10, 0.26)",
  pillText: "#FFE666",
};

const LIGHT: Look = {
  surface: "#FBFBF8",
  card: "rgba(251, 251, 248, 0.90)",
  accent: "#D99B00",
  hairline: "rgba(0, 0, 0, 0.09)",
  muted: "#8E8E93",
  text: "#1C1C1E",
  past: 0.45,
  caret: "#D99B00",
  pill: "rgba(250, 204, 21, 0.45)",
  pillText: "#1C1C1E",
};

/** One word placed in its line: its row, where it starts and the width of each of its prefixes. */
interface PlacedWord {
  word: Word;
  text: string;
  row: number;
  x: number;
  width: number;
  /** prefix[k] is the width of the first k characters; prefix[n] is the whole word. */
  prefix: number[];
}

/** One line of the note, wrapped to the column once. */
interface NoteLine {
  words: PlacedWord[];
  rows: number;
  /** Top of the line in the note, from the top of the body. */
  top: number;
  height: number;
}

/** Where the note sits in the frame, and its parts. */
interface Frame {
  /** The note itself (the whole frame on "stage", a floating card otherwise). */
  x: number;
  y: number;
  w: number;
  h: number;
  card: boolean;
  /** The text column. */
  colX: number;
  colW: number;
  /** Body text size, and the unit the chrome is measured in. */
  px: number;
  u: number;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

function clock(t: number) {
  const s = Math.max(0, Math.floor(t));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * "Notlar": the words typed onto a phone note as they are spoken. The line being spoken types
 * letter by letter across each word's own time, behind a gold caret that is solid while typing
 * and blinks while waiting; the spoken word, and every loud one, is swept with a yellow
 * highlighter. Lines already typed dim and scroll up under the note's header, so the line being
 * typed keeps to the same place. On the stage the note fills the frame; over a picture it floats
 * as a card, so the picture shows around it.
 */
export class NotlarScene {
  private groups: Cue[];
  /** Laid out on first draw (it measures with the canvas), again if the font changes. */
  private lines: NoteLine[] | null = null;
  private layoutKey = "";

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
    private loud: Set<Word>,
  ) {
    // Lines as they are spoken; an aligned text's own lines always start anew (Word.cue).
    this.groups = buildCues(words, { gap: 1.0, maxDuration: 7, maxChars: 44 });
  }

  draw(ctx: OffscreenCanvasRenderingContext2D, pal: KineticPalette, fontId: FontId, backdrop: KineticBackdrop, t: number) {
    const look = pal.id === "krem" ? LIGHT : DARK;
    const fr = this.frame(backdrop === "stage");
    const { px, u } = fr;
    const font = fontById(fontId);
    const bodyFont = `${captionWeight(font, 500)} ${px}px ${captionStack(font.id)}`;
    const lineH = px * 1.34;

    ctx.save();
    this.drawSurface(ctx, fr, look);

    // ---- Chrome: navigation, hairline, date.
    const navPx = Math.max(7, Math.round(px * 0.74));
    const navY = fr.y + u * 0.065;
    const padX = fr.card ? fr.w * 0.055 : Math.max(fr.w * 0.045, u * 0.05);
    const tr = this.lang.toLowerCase().startsWith("tr");
    ctx.textBaseline = "middle";
    ctx.fillStyle = look.accent;
    ctx.font = `400 ${navPx}px ${UI_STACK}`;
    ctx.textAlign = "left";
    // The back chevron is drawn, not typed, so it looks the same in any face.
    const chev = navPx * 0.36;
    const cx0 = fr.x + padX;
    ctx.strokeStyle = look.accent;
    ctx.lineWidth = Math.max(1.5, navPx * 0.11);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(cx0 + chev * 0.62, navY - chev);
    ctx.lineTo(cx0, navY);
    ctx.lineTo(cx0 + chev * 0.62, navY + chev);
    ctx.stroke();
    ctx.fillText(tr ? "Notlar" : "Notes", cx0 + chev * 0.62 + navPx * 0.4, navY);
    ctx.textAlign = "right";
    ctx.font = `600 ${navPx}px ${UI_STACK}`;
    const doneLabel = tr ? "Bitti" : "Done";
    const right = fr.x + fr.w - padX;
    ctx.fillText(doneLabel, right, navY);
    // The "more" button: three dots in a ring, left of Done.
    const doneW = ctx.measureText(doneLabel).width;
    const ring = navPx * 0.52;
    const rx = right - doneW - navPx * 0.9 - ring;
    ctx.lineWidth = Math.max(1.2, navPx * 0.085);
    ctx.beginPath();
    ctx.arc(rx, navY, ring, 0, Math.PI * 2);
    ctx.stroke();
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath();
      ctx.arc(rx + i * ring * 0.42, navY, Math.max(0.8, ring * 0.1), 0, Math.PI * 2);
      ctx.fill();
    }

    const hairY = navY + navPx * 1.05;
    ctx.fillStyle = look.hairline;
    ctx.fillRect(fr.x + (fr.card ? 0 : padX * 0.5), hairY, fr.w - (fr.card ? 0 : padX), Math.max(1, u * 0.0012));

    const datePx = Math.max(6, Math.round(px * 0.48));
    const dateY = hairY + datePx * 1.6;
    ctx.fillStyle = look.muted;
    ctx.textAlign = "center";
    ctx.font = `500 ${datePx}px ${UI_STACK}`;
    ctx.fillText(clock(t), fr.x + fr.w / 2, dateY);

    // ---- Body.
    const bodyTop = dateY + datePx * 0.6 + px * 0.55;
    const bodyBottom = fr.y + fr.h - (fr.card ? u * 0.05 : u * 0.06);
    const bodyH = bodyBottom - bodyTop;
    ctx.font = bodyFont;
    const key = `${fontId}|${px}|${fr.colW}`;
    if (!this.lines || this.layoutKey !== key) {
      this.lines = this.layout(ctx, fr.colW, lineH, px * 0.42, !!font.capsOnly);
      this.layoutKey = key;
    }
    const lines = this.lines;
    const gs = this.groups;

    // The newest line begun (its scroll starts a little before its first word).
    let a = -1;
    for (let lo = 0, hi = gs.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (gs[mid].start - LEAD <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }

    // Scroll so the line being typed ends at the anchor, easing from where the last one sat.
    const anchor = bodyH * 0.64;
    const target = (i: number) => (i < 0 ? 0 : Math.max(0, lines[i].top + lines[i].height - anchor));
    const e = a >= 0 ? easeInOutCubic((t - (gs[a].start - LEAD)) / SCROLL) : 1;
    const scroll = a >= 0 ? target(a - 1) + (target(a) - target(a - 1)) * e : 0;
    const y0 = bodyTop - scroll;

    ctx.beginPath();
    ctx.rect(fr.x, bodyTop, fr.w, Math.max(0, bodyH));
    ctx.clip();
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    const fadeH = px * 1.8;
    const pillPadX = px * 0.14;
    const pillH = px * 1.12;
    const pillR = px * 0.24;
    let caret: { x: number; y: number; typing: boolean; since: number } | null = null;

    for (let i = 0; i <= a; i++) {
      const ln = lines[i];
      const top = y0 + ln.top;
      if (top > bodyBottom || top + ln.height < bodyTop - lineH) continue;
      const active = i === a;
      const dimK = active ? 0 : clamp01((t - gs[i + 1].start) / DIM);
      const lineAlpha = 1 + (look.past - 1) * dimK;

      let lastTyped: PlacedWord | null = null;
      for (const pw of ln.words) {
        const w = pw.word;
        if (w.start > t) break;
        const dur = Math.max(0.06, w.end - w.start);
        const p = clamp01((t - w.start) / dur);
        const cy = top + pw.row * lineH + lineH / 2;
        const edge = top + pw.row * lineH;
        const fade = clamp01((edge + lineH - bodyTop) / fadeH);
        if (fade <= 0) {
          lastTyped = pw;
          continue;
        }
        const x = fr.colX + pw.x;

        // How far the word has typed: whole letters plus the one coming in, so it never jumps.
        const n = pw.prefix.length - 1;
        const f = p * n;
        const k = Math.min(n - 1, Math.floor(f));
        const reveal = p >= 1 ? pw.width : pw.prefix[k] + (pw.prefix[k + 1] - pw.prefix[k]) * (f - k);

        // The highlighter: loud words keep it; the spoken word of the active line has it while spoken.
        const loud = this.loud.has(w);
        let pillA = 0;
        if (loud) pillA = 1;
        else if (active && t < w.end + LINGER) pillA = 1 - clamp01((t - w.end) / LINGER);
        const sweep = active ? easeOutCubic((t - w.start) / Math.max(0.12, dur)) : 1;

        ctx.globalAlpha = lineAlpha * fade;
        if (pillA > 0 && sweep > 0) {
          ctx.globalAlpha = lineAlpha * fade * pillA;
          ctx.fillStyle = look.pill;
          const pw2 = (pw.width + pillPadX * 2) * sweep;
          ctx.beginPath();
          ctx.roundRect(x - pillPadX, cy - pillH / 2, pw2, pillH, Math.min(pillR, pw2 / 2));
          ctx.fill();
        }

        const clipped = reveal < pw.width;
        if (clipped) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x - px, top + pw.row * lineH - px, reveal + px, lineH + px * 2);
          ctx.clip();
        }
        ctx.globalAlpha = lineAlpha * fade;
        ctx.fillStyle = look.text;
        ctx.fillText(pw.text, x, cy);
        if (pillA > 0) {
          ctx.globalAlpha = lineAlpha * fade * pillA;
          ctx.fillStyle = look.pillText;
          ctx.fillText(pw.text, x, cy);
        }
        if (clipped) ctx.restore();

        if (active) caret = { x: x + reveal, y: cy, typing: p < 1, since: w.end };
        lastTyped = pw;
      }
      // Before the active line's first word, the caret waits at its start.
      if (active && !lastTyped) {
        caret = { x: fr.colX, y: top + lineH / 2, typing: false, since: gs[i].start - LEAD };
      }
    }
    if (a < 0) caret = { x: fr.colX, y: y0 + lineH / 2, typing: false, since: 0 };

    // ---- Caret: solid while typing, else a soft blink.
    if (caret) {
      const idle = t - caret.since;
      const on = caret.typing || idle < SOLID ? 1 : clamp01(0.5 + Math.cos(2 * Math.PI * BLINK * (idle - SOLID)) * 2.5);
      if (on > 0) {
        const cw = Math.max(2, Math.min(3, px * 0.06));
        const ch = px * 1.1;
        ctx.globalAlpha = on;
        ctx.fillStyle = look.caret;
        ctx.beginPath();
        ctx.roundRect(caret.x + px * 0.05, caret.y - ch / 2, cw, ch, cw / 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  /** The note's place in the frame: the whole frame on the stage, a card over anything else. */
  private frame(stage: boolean): Frame {
    const { W, H } = this;
    const landscape = W / H > 1.25;
    if (stage) {
      const u = Math.min(W, H);
      const colW = landscape ? Math.min(W * 0.62, u * 1.15) : W * 0.85;
      const px = Math.max(10, Math.round(Math.min(colW * 0.062, u * 0.065)));
      return { x: 0, y: 0, w: W, h: H, card: false, colX: (W - colW) / 2, colW, px, u };
    }
    const w = landscape ? W * 0.64 : W * 0.84;
    const h = landscape ? H * 0.84 : Math.min(H * 0.8, w * 1.3);
    const x = (W - w) / 2;
    const y = (H - h) / 2;
    const u = Math.min(w, h);
    const pad = landscape ? w * 0.07 : w * 0.075;
    const colW = w - pad * 2;
    const px = Math.max(10, Math.round(Math.min(colW * 0.062, u * 0.065)));
    return { x, y, w, h, card: true, colX: x + pad, colW, px, u };
  }

  /** The Notes surface: the whole frame on the stage, else a floating card with a hairline. */
  private drawSurface(ctx: OffscreenCanvasRenderingContext2D, fr: Frame, look: Look) {
    if (!fr.card) {
      ctx.fillStyle = look.surface;
      ctx.fillRect(0, 0, this.W, this.H);
      return;
    }
    const r = fr.u * 0.045;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.38)";
    ctx.shadowBlur = Math.min(28, fr.u * 0.07);
    ctx.shadowOffsetY = fr.u * 0.022;
    ctx.fillStyle = look.card;
    ctx.beginPath();
    ctx.roundRect(fr.x, fr.y, fr.w, fr.h, r);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = look.hairline;
    ctx.lineWidth = Math.max(1, fr.u * 0.0015);
    ctx.beginPath();
    ctx.roundRect(fr.x + 0.5, fr.y + 0.5, fr.w - 1, fr.h - 1, r);
    ctx.stroke();
  }

  /** The lines wrapped to maxW and stacked down the note. `ctx` holds the body font. */
  private layout(ctx: OffscreenCanvasRenderingContext2D, maxW: number, lineH: number, gap: number, caps: boolean): NoteLine[] {
    const space = ctx.measureText(" ").width;
    let top = 0;
    return this.groups.map((g) => {
      const texts = g.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text));
      const widths = texts.map((tx) => ctx.measureText(tx).width);
      const rows = wrapWords(widths, space, maxW);
      const words: PlacedWord[] = [];
      rows.forEach((ix, row) => {
        let x = 0;
        for (const i of ix) {
          const chars = Array.from(texts[i]);
          const prefix = [0];
          let acc = "";
          for (let c = 0; c < chars.length - 1; c++) {
            acc += chars[c];
            prefix.push(ctx.measureText(acc).width);
          }
          prefix.push(widths[i]);
          words.push({ word: g.words[i], text: texts[i], row, x, width: widths[i], prefix });
          x += widths[i] + space;
        }
      });
      const line: NoteLine = { words, rows: rows.length, top, height: rows.length * lineH };
      top += line.height + gap;
      return line;
    });
  }

  destroy() {
    this.groups = [];
    this.lines = null;
    this.loud = new Set();
  }
}
