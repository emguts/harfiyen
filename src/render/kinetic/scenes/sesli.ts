import { captionStack, captionWeight, fontById, type FontId } from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues, type Cue } from "../../../lib/cues";
import { BAND_RATE } from "../../bands";
import { easeOutCubic, upperWord, wrapWords } from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** A new voice message slides in this long before its first word... */
const MSG_LEAD = 0.18;
/** ...and the cross-fade (bubble or transcript line) takes this long. */
const FADE = 0.28;
/** Consecutive lines join one voice message while it stays this short (seconds). */
const MSG_MAX = 24;
/** The transcript never runs past this many lines; longer lines set smaller. */
const MAX_LINES = 3;
/** The pause button turns into play over this long once the last word ends. */
const PLAY_FADE = 0.2;
/** Unplayed bars and upcoming words. */
const BAR_DIM = 0.34;
const WORD_DIM = 0.46;

const META_GRAY = "#8E8E93";

type BubbleKind = "gray" | "blue" | "green" | "purple";

/** Bubble kinds by speaker number: the first speaker is received (left), the second sent (right). */
const SPEAKER_KINDS: BubbleKind[] = ["gray", "blue", "green", "purple"];

interface Look {
  dark: boolean;
  fill: Record<BubbleKind, [string, string]>;
  fg: Record<BubbleKind, string>;
  /** Played waveform bars. */
  bar: Record<BubbleKind, string>;
  divider: Record<BubbleKind, string>;
  /** The round button and the glyph inside it. */
  button: Record<BubbleKind, string>;
  glyph: Record<BubbleKind, string>;
}

const DARK: Look = {
  dark: true,
  fill: {
    blue: ["#1B8CFF", "#0A84FF"],
    gray: ["#262629", "#262629"],
    green: ["#3FD462", "#30D158"],
    purple: ["#B65FE3", "#AF52DE"],
  },
  fg: { blue: "#FFFFFF", gray: "#FFFFFF", green: "#FFFFFF", purple: "#FFFFFF" },
  bar: { blue: "#FFFFFF", gray: "#FFFFFF", green: "#FFFFFF", purple: "#FFFFFF" },
  divider: {
    blue: "rgba(255,255,255,0.22)",
    gray: "rgba(255,255,255,0.22)",
    green: "rgba(255,255,255,0.22)",
    purple: "rgba(255,255,255,0.22)",
  },
  button: { blue: "#FFFFFF", gray: "#FFFFFF", green: "#FFFFFF", purple: "#FFFFFF" },
  glyph: { blue: "#0A84FF", gray: "#0A84FF", green: "#30D158", purple: "#AF52DE" },
};

const LIGHT: Look = {
  dark: false,
  fill: {
    blue: ["#1A88FF", "#007AFF"],
    gray: ["#E9E9EB", "#E9E9EB"],
    green: ["#3FD462", "#30D158"],
    purple: ["#B65FE3", "#AF52DE"],
  },
  fg: { blue: "#FFFFFF", gray: "#000000", green: "#FFFFFF", purple: "#FFFFFF" },
  bar: { blue: "#FFFFFF", gray: "#111111", green: "#FFFFFF", purple: "#FFFFFF" },
  divider: {
    blue: "rgba(255,255,255,0.22)",
    gray: "rgba(0,0,0,0.12)",
    green: "rgba(255,255,255,0.22)",
    purple: "rgba(255,255,255,0.22)",
  },
  button: { blue: "#FFFFFF", gray: "#FFFFFF", green: "#FFFFFF", purple: "#FFFFFF" },
  glyph: { blue: "#007AFF", gray: "#007AFF", green: "#30D158", purple: "#AF52DE" },
};

/** One voice message: a run of transcript lines from one speaker, with its own waveform. */
interface Message {
  start: number;
  end: number;
  cues: Cue[];
  kind: BubbleKind;
  side: "left" | "right";
  name: string | null;
  /** Bar heights, 0..1, across [start, end]. */
  bars: Float32Array;
}

interface CueLayout {
  rows: number[][];
  wordX: number[];
  texts: string[];
}

interface MessageLayout {
  /** Transcript text size, shrunk so every line of the message fits in MAX_LINES rows. */
  tp: number;
  lineH: number;
  lines: number;
  cues: CueLayout[];
  h: number;
}

interface Layout {
  key: string;
  /** Base unit: the chrome (button, bars, timer) scales with it. */
  u: number;
  bw: number;
  padX: number;
  padY: number;
  rowH: number;
  btnD: number;
  digitW: number;
  colonW: number;
  timerW: number;
  barsX0: number;
  barsX1: number;
  gap: number;
  radius: number;
  metaPx: number;
  msgs: MessageLayout[];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Deterministic 0..1 noise. */
const hash = (n: number) => {
  const s = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
};

const mss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * One rounded bubble and its tail as a single path, the tail at the bottom right of a box from
 * (0, 0) to (w, h). Mirror the transform for a left bubble. No cut-out, so it stays clean over
 * the picture or the aura.
 */
function bubblePath(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number, r: number) {
  const rr = Math.min(r, h / 2, w / 2);
  const tw = rr * 0.42;
  ctx.beginPath();
  ctx.moveTo(rr, 0);
  ctx.lineTo(w - rr, 0);
  ctx.arc(w - rr, rr, rr, -Math.PI / 2, 0);
  ctx.lineTo(w, h - rr * 0.95);
  ctx.bezierCurveTo(w, h - rr * 0.3, w + tw * 0.35, h - rr * 0.04, w + tw, h);
  ctx.bezierCurveTo(w + tw * 0.25, h + rr * 0.04, w - rr * 0.18, h - rr * 0.14, w - rr * 0.52, h - rr * 0.07);
  ctx.quadraticCurveTo(w - rr * 0.72, h, w - rr * 1.05, h);
  ctx.lineTo(rr, h);
  ctx.arc(rr, h - rr, rr, Math.PI / 2, Math.PI);
  ctx.lineTo(0, rr);
  ctx.arc(rr, rr, rr, Math.PI, Math.PI * 1.5);
  ctx.closePath();
}

function roundedBar(ctx: OffscreenCanvasRenderingContext2D, x: number, cy: number, w: number, h: number) {
  const r = Math.min(w / 2, h / 2);
  const top = cy - h / 2;
  ctx.beginPath();
  ctx.moveTo(x + r, top);
  ctx.arc(x + w - r, top + r, r, -Math.PI / 2, 0);
  ctx.lineTo(x + w, top + h - r);
  ctx.arc(x + w - r, top + h - r, r, 0, Math.PI / 2);
  ctx.lineTo(x + r, top + h);
  ctx.arc(x + r, top + h - r, r, Math.PI / 2, Math.PI);
  ctx.lineTo(x, top + r);
  ctx.arc(x + r, top + r, r, Math.PI, Math.PI * 1.5);
  ctx.closePath();
  ctx.fill();
}

/**
 * Bar heights for a message from the recorded loudness (the speech band's log-mel mean at
 * BAND_RATE), each bar the loudest stretch of its slice, scaled to the message's own range.
 */
function barsFromLoudness(loud: Float32Array, start: number, end: number, n: number): Float32Array {
  const raw = new Float32Array(n);
  const span = Math.max(1e-3, end - start);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, Math.floor((start + (span * i) / n) * BAND_RATE));
    const b = Math.min(loud.length, Math.max(a + 1, Math.ceil((start + (span * (i + 1)) / n) * BAND_RATE)));
    let max = -Infinity;
    let sum = 0;
    let c = 0;
    for (let f = a; f < b; f++) {
      const v = loud[f];
      if (!Number.isFinite(v)) continue;
      max = Math.max(max, v);
      sum += v;
      c++;
    }
    raw[i] = c ? 0.6 * max + 0.4 * (sum / c) : -16;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of raw) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  // A near-flat stretch stays low rather than blowing up its noise.
  hi = Math.max(hi, lo + 2.5);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = 0.1 + 0.9 * Math.pow(clamp01((raw[i] - lo) / (hi - lo)), 1.15);
  return out;
}

/** Without a recording (the style card): an organic wave that swells over each word. */
function barsFromWords(words: Word[], start: number, end: number, n: number, seed: number): Float32Array {
  const raw = new Float32Array(n);
  const span = Math.max(1e-3, end - start);
  let wi = 0;
  for (let i = 0; i < n; i++) {
    const tc = start + (span * (i + 0.5)) / n;
    while (wi < words.length - 1 && words[wi].end < tc) wi++;
    const w = words[wi];
    const jitter = hash(i * 1.7 + seed * 31.1);
    if (w && tc >= w.start - 0.04 && tc <= w.end + 0.04) {
      const frac = clamp01((tc - w.start) / Math.max(0.05, w.end - w.start));
      const env = Math.pow(Math.sin(Math.PI * (0.08 + 0.84 * frac)), 0.6);
      const accent = 0.75 + 0.25 * hash(wi * 3.3 + seed);
      raw[i] = 0.3 + 0.7 * env * accent * (0.5 + 0.5 * jitter);
    } else raw[i] = 0.08 + 0.1 * jitter;
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = raw[Math.max(0, i - 1)];
    const b = raw[Math.min(n - 1, i + 1)];
    out[i] = Math.max(0.1, Math.min(1, 0.25 * a + 0.5 * raw[i] + 0.25 * b));
  }
  return out;
}

/**
 * "Sesli": the words as an Apple Messages voice message. A blue sent bubble (or, with told-apart
 * speakers, each speaker's own side and colour) holds a pause button, a waveform from the real
 * loudness that fills left to right as it plays, and a timer; under a hairline, the live
 * transcript of the line being said lights up word by word and slides on to the next line.
 * Everything is a function of t.
 */
export class SesliScene {
  private msgs: Message[] = [];
  private layout: Layout | null = null;
  private readonly lastEnd: number;
  private readonly caption: string;
  private readonly barCount: number;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
    speakers: string[] | null = null,
    loudness: Float32Array | null = null,
  ) {
    this.lastEnd = words.length ? words[words.length - 1].end : 0;
    const label = lang.startsWith("tr") ? "Sesli Mesaj" : "Audio Message";
    this.caption = `${label} • ${mss(this.lastEnd)}`;
    const portrait = H > W;
    const square = Math.abs(W - H) <= Math.min(W, H) * 0.12;
    this.barCount = portrait ? 32 : square ? 30 : 36;
    if (!words.length) return;

    const distinct = new Set<number>();
    for (const w of words) if (w.speaker !== undefined) distinct.add(w.speaker);
    const multi = !!speakers && speakers.length > 1 && distinct.size >= 2;
    const useLoud = !!loudness && loudness.length > 2 && loudness.length / BAND_RATE >= this.lastEnd * 0.8;

    const cues = buildCues(words, { gap: 1.0, maxDuration: 7, maxChars: 56 });
    let cur: Omit<Message, "bars"> | null = null;
    const groups: Omit<Message, "bars">[] = [];
    for (const c of cues) {
      const s = multi ? (c.words[0].speaker ?? 0) : -1;
      const kind: BubbleKind = multi ? SPEAKER_KINDS[s % SPEAKER_KINDS.length] : "blue";
      const sameSpeaker = !!cur && (!multi || (cur.cues[0].words[0].speaker ?? 0) === s);
      if (cur && sameSpeaker && c.end - cur.start <= MSG_MAX) {
        cur.cues.push(c);
        cur.end = c.end;
        continue;
      }
      const side = kind === "gray" || kind === "green" ? "left" : "right";
      const prevSpeaker: number = groups.length ? (groups[groups.length - 1].cues[0].words[0].speaker ?? 0) : -1;
      const name: string | null = multi && s !== prevSpeaker ? (speakers?.[s] ?? null) : null;
      cur = { start: c.start, end: c.end, cues: [c], kind, side, name };
      groups.push(cur);
    }
    this.msgs = groups.map((g, i) => {
      const ws = g.cues.flatMap((c) => c.words);
      const bars =
        useLoud && loudness
          ? barsFromLoudness(loudness, g.start, g.end, this.barCount)
          : barsFromWords(ws, g.start, g.end, this.barCount, i + 1);
      return { ...g, bars };
    });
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
    const { W, H } = this;
    const look = pal.id === "krem" ? LIGHT : DARK;
    const picture = backdrop !== "stage";

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!picture) {
      ctx.fillStyle = look.dark ? "#000000" : "#FFFFFF";
      ctx.fillRect(0, 0, W, H);
    }
    const ms = this.msgs;
    if (!ms.length) {
      ctx.restore();
      return;
    }

    const font = fontById(fontId);
    const stack = captionStack(font.id);
    const textCss = (px: number) => `${captionWeight(font, 560)} ${px}px ${stack}`;
    const metaCss = (px: number) => `${captionWeight(font, 500)} ${px}px ${stack}`;
    const L = this.layoutFor(ctx, font.id, textCss, metaCss, !!font.capsOnly);
    ctx.textBaseline = "alphabetic";
    ctx.lineJoin = "round";

    // The message on screen: the newest one whose lead-in has begun (the first before it starts).
    let m = 0;
    for (let lo = 0, hi = ms.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (ms[mid].start - MSG_LEAD <= t) {
        m = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const k = m > 0 ? easeOutCubic((t - (ms[m].start - MSG_LEAD)) / FADE) : 1;
    const slide = L.u * 1.4;
    const env = { energy: clamp01(energy), punch: clamp01(punch) };
    if (k < 1) this.drawMessage(ctx, look, L, m - 1, t, 1 - k, -k * slide, picture, textCss, metaCss, font.capsOnly, env);
    this.drawMessage(ctx, look, L, m, t, k, (1 - k) * slide, picture, textCss, metaCss, font.capsOnly, env);
    ctx.restore();
  }

  private drawMessage(
    ctx: OffscreenCanvasRenderingContext2D,
    look: Look,
    L: Layout,
    mi: number,
    t: number,
    alpha: number,
    dy: number,
    picture: boolean,
    textCss: (px: number) => string,
    metaCss: (px: number) => string,
    caps: boolean | undefined,
    env: { energy: number; punch: number },
  ) {
    if (alpha <= 0.002) return;
    const { W, H } = this;
    const msg = this.msgs[mi];
    const ml = L.msgs[mi];
    const right = msg.side === "right";
    const fg = look.fg[msg.kind];

    const nameH = msg.name ? L.metaPx * 1.5 : 0;
    const capH = L.metaPx * 1.9;
    const blockH = nameH + ml.h + capH;
    const x = (W - L.bw) / 2;
    const top = (H - blockH) / 2 + nameH + dy;
    const bottom = top + ml.h;

    const shadowOff = () => {
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    };
    const metaShadow = () => {
      if (picture) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = L.metaPx * 0.4;
        ctx.shadowOffsetY = 0;
      } else shadowOff();
    };

    ctx.save();
    ctx.globalAlpha = alpha;

    // The speaker's name above the bubble, on its tail side.
    if (msg.name) {
      ctx.font = metaCss(L.metaPx);
      ctx.textAlign = right ? "right" : "left";
      ctx.fillStyle = META_GRAY;
      metaShadow();
      const name = caps ? upperWord(msg.name, this.lang) : msg.name;
      ctx.fillText(name, right ? x + L.bw - L.padX * 0.6 : x + L.padX * 0.6, top - L.metaPx * 0.5);
    }

    // The bubble: one path, mirrored for the left side, floating on a soft shadow over a picture.
    ctx.save();
    ctx.translate(right ? x : x + L.bw, top);
    if (!right) ctx.scale(-1, 1);
    const [c0, c1] = look.fill[msg.kind];
    if (c0 === c1) ctx.fillStyle = c0;
    else {
      const grad = ctx.createLinearGradient(0, 0, 0, ml.h);
      grad.addColorStop(0, c0);
      grad.addColorStop(1, c1);
      ctx.fillStyle = grad;
    }
    if (picture) {
      ctx.shadowColor = "rgba(0, 0, 0, 0.34)";
      ctx.shadowBlur = Math.min(28, L.u * 1.1);
      ctx.shadowOffsetY = L.u * 0.28;
    }
    bubblePath(ctx, L.bw, ml.h, L.radius);
    ctx.fill();
    ctx.restore();
    shadowOff();

    // The waveform row.
    const rowCy = top + L.padY + L.rowH / 2;
    const span = Math.max(1e-3, msg.end - msg.start);
    const p = clamp01((t - msg.start) / span);
    const playing = t >= msg.start && t <= msg.end;

    // Pause while there is still something to say; play once it is all said.
    const bx = x + L.padX + L.btnD / 2;
    const r = L.btnD / 2;
    ctx.fillStyle = look.button[msg.kind];
    ctx.beginPath();
    ctx.arc(bx, rowCy, r, 0, Math.PI * 2);
    ctx.fill();
    const play = clamp01((t - this.lastEnd) / PLAY_FADE);
    ctx.fillStyle = look.glyph[msg.kind];
    if (play < 1) {
      ctx.save();
      ctx.globalAlpha = alpha * (1 - play);
      const bh = r * 0.78;
      const bwid = r * 0.26;
      const gap = r * 0.2;
      roundedBar(ctx, bx - gap - bwid, rowCy, bwid, bh);
      roundedBar(ctx, bx + gap, rowCy, bwid, bh);
      ctx.restore();
    }
    if (play > 0) {
      ctx.save();
      ctx.globalAlpha = alpha * play;
      const s = r * 0.4;
      const cx = bx + s * 0.18;
      ctx.beginPath();
      ctx.moveTo(cx - s * 0.75, rowCy - s);
      ctx.lineTo(cx + s * 1.0, rowCy);
      ctx.lineTo(cx - s * 0.75, rowCy + s);
      ctx.closePath();
      ctx.lineJoin = "round";
      ctx.lineWidth = s * 0.28;
      ctx.strokeStyle = look.glyph[msg.kind];
      ctx.stroke();
      ctx.fill();
      ctx.restore();
    }

    // Bars: played ones bright, the rest dim, the one under the playhead breathing with the voice.
    const n = msg.bars.length;
    const slot = (L.barsX1 - L.barsX0) / n;
    const barW = Math.max(1, slot * 0.56);
    const maxH = L.rowH * 0.8;
    const minH = barW;
    const head = p * n;
    const lift = 0.1 + 0.28 * env.energy + 0.32 * env.punch;
    ctx.fillStyle = look.bar[msg.kind];
    for (let i = 0; i < n; i++) {
      const cov = clamp01(head - i);
      let h = minH + (maxH - minH) * msg.bars[i];
      if (playing) {
        const bump = Math.max(0, 1 - Math.abs(i + 0.5 - head) / 1.6);
        h *= 1 + bump * (lift + 0.05 * Math.sin(t * 11 + i));
      }
      h = Math.min(L.rowH * 0.96, Math.max(minH, h));
      ctx.globalAlpha = alpha * (BAR_DIM + (1 - BAR_DIM) * cov);
      roundedBar(ctx, L.barsX0 + x + i * slot + (slot - barW) / 2, rowCy, barW, h);
    }
    ctx.globalAlpha = alpha;

    // The timer: elapsed while playing, the length otherwise, in fixed-width digits.
    const timer = mss(playing ? t - msg.start : span);
    ctx.font = metaCss(L.metaPx);
    ctx.textAlign = "center";
    ctx.fillStyle = fg;
    const cellW = (ch: string) => (ch === ":" ? L.colonW : L.digitW);
    let tw = 0;
    for (const ch of timer) tw += cellW(ch);
    let tx = x + L.bw - L.padX - tw;
    const tBase = rowCy + L.metaPx * 0.36;
    for (const ch of timer) {
      const w = cellW(ch);
      ctx.fillText(ch, tx + w / 2, tBase);
      tx += w;
    }

    // The hairline under the waveform.
    const divY = top + L.padY + L.rowH + L.gap;
    ctx.fillStyle = look.divider[msg.kind];
    const hair = Math.max(1, L.u * 0.06);
    ctx.fillRect(x + L.padX, Math.round(divY - hair / 2), L.bw - L.padX * 2, hair);

    // The transcript: the line being said, cross-fading and sliding up to the next.
    const areaTop = divY + L.gap;
    const areaH = ml.lines * ml.lineH;
    let ci = 0;
    for (let i = 0; i < msg.cues.length; i++) if (msg.cues[i].start <= t) ci = i;
    const ck = ci > 0 ? easeOutCubic((t - msg.cues[ci].start) / FADE) : 1;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + L.padX * 0.5, areaTop - ml.tp * 0.2, L.bw - L.padX, areaH + ml.tp * 0.45);
    ctx.clip();
    ctx.font = textCss(ml.tp);
    ctx.textAlign = "left";
    const drawCue = (idx: number, a: number, oy: number) => {
      if (a <= 0.002) return;
      const cue = msg.cues[idx];
      const cl = ml.cues[idx];
      const ascent = ml.tp * 0.76;
      cl.rows.forEach((row, ri) => {
        const baseY = areaTop + oy + ri * ml.lineH + (ml.lineH - ml.tp) / 2 + ascent;
        for (const wi of row) {
          const w = cue.words[wi];
          const said = w.start <= t;
          const text = cl.texts[wi];
          const wx = x + L.padX + cl.wordX[wi];
          ctx.globalAlpha = alpha * a * (said ? 1 : WORD_DIM);
          ctx.fillStyle = fg;
          ctx.fillText(text, wx, baseY);
          if (said && t < w.end) {
            ctx.strokeStyle = fg;
            ctx.lineWidth = ml.tp * 0.045;
            ctx.strokeText(text, wx, baseY);
          }
        }
      });
    };
    const cslide = ml.lineH * 0.7;
    if (ck < 1) drawCue(ci - 1, 1 - ck, -ck * cslide);
    drawCue(ci, ck, (1 - ck) * cslide);
    ctx.restore();

    // "Audio Message • 0:14" under the bubble, on its tail side.
    ctx.globalAlpha = alpha;
    ctx.font = metaCss(L.metaPx);
    ctx.textAlign = right ? "right" : "left";
    ctx.fillStyle = META_GRAY;
    metaShadow();
    ctx.fillText(this.caption, right ? x + L.bw - L.padX * 0.4 : x + L.padX * 0.4, bottom + L.metaPx * 1.45);
    ctx.restore();
  }

  /** Measures the chrome and every transcript line once per font (the canvas must hold it to measure). */
  private layoutFor(
    ctx: OffscreenCanvasRenderingContext2D,
    id: FontId,
    textCss: (px: number) => string,
    metaCss: (px: number) => string,
    caps: boolean,
  ): Layout {
    const { W, H } = this;
    const key = `${id}|${caps}|${W}x${H}`;
    if (this.layout && this.layout.key === key) return this.layout;

    const portrait = H > W;
    const square = Math.abs(W - H) <= Math.min(W, H) * 0.12;
    const bw = W * (portrait ? 0.88 : square ? 0.8 : 0.66);
    const u = Math.max(9, bw * (portrait ? 0.05 : 0.046));
    const padX = u * 0.95;
    const padY = u * 0.72;
    const rowH = u * 2.3;
    const btnD = u * 1.85;
    const gap = u * 0.6;
    const radius = u * 1.15;
    const metaPx = Math.max(8, Math.round(u * 0.72));

    ctx.save();
    ctx.font = metaCss(metaPx);
    let digitW = 0;
    for (let d = 0; d <= 9; d++) digitW = Math.max(digitW, ctx.measureText(String(d)).width);
    const colonW = ctx.measureText(":").width;
    const timerW = digitW * 3 + colonW;
    const barsX0 = padX + btnD + u * 0.75;
    const barsX1 = bw - padX - timerW - u * 0.75;

    const maxText = bw - padX * 2;
    const msgs = this.msgs.map((msg): MessageLayout => {
      const texts = msg.cues.map((c) => c.words.map((w) => (caps ? upperWord(w.text, this.lang) : w.text)));
      let tp = u;
      let cues: CueLayout[] = [];
      let lines = 1;
      // Set the lines smaller until the longest fits in MAX_LINES rows (to 70% of the base size).
      for (let step = 0; step < 7; step++) {
        tp = u * (1 - step * 0.05);
        ctx.font = textCss(tp);
        const space = ctx.measureText(" ").width;
        lines = 1;
        cues = texts.map((tx) => {
          const widths = tx.map((s) => ctx.measureText(s).width);
          const rows = wrapWords(widths, space, maxText);
          const wordX: number[] = new Array(tx.length).fill(0);
          for (const row of rows) {
            let cx = 0;
            row.forEach((wi, j) => {
              if (j) cx += space;
              wordX[wi] = cx;
              cx += widths[wi];
            });
          }
          lines = Math.max(lines, rows.length);
          return { rows, wordX, texts: tx };
        });
        if (lines <= MAX_LINES) break;
      }
      lines = Math.min(lines, MAX_LINES);
      const lineH = tp * 1.3;
      const h = padY + rowH + gap * 2 + lines * lineH + padY * 0.9;
      return { tp, lineH, lines, cues, h };
    });
    ctx.restore();

    this.layout = { key, u, bw, padX, padY, rowH, btnD, digitW, colonW, timerW, barsX0, barsX1, gap, radius, metaPx, msgs };
    return this.layout;
  }

  destroy(): void {
    this.msgs = [];
    this.layout = null;
  }
}
