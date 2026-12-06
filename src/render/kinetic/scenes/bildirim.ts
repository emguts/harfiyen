import {
  captionStack,
  captionWeight,
  fontById,
  type FontId,
} from "../../../captions/fonts";
import type { Word } from "../../../engine";
import { buildCues } from "../../../lib/cues";
import {
  easeInOutCubic,
  easeOutBack,
  easeOutCubic,
  upperWord,
  withAlpha,
  wrapWords,
} from "../drawUtils";
import type { KineticBackdrop, KineticPalette } from "../types";

/** A notification drops in this long before its first word. */
const ENTER_LEAD = 0.08;
/** How long the drop-in (and the push of the older cards) lasts. */
const ENTER_TIME = 0.34;
/** Body text never takes more than this many lines in a card. */
const MAX_LINES = 2;

/** Older notifications step down in opacity and scale by depth (0 = newest). */
const DEPTH_ALPHA = [1, 0.84, 0.68, 0.52, 0.4];
const DEPTH_SCALE = [1, 0.985, 0.97, 0.955, 0.94];

/** Badge colours by speaker number: Messages green, blue, purple, orange. */
const SPEAKER_COLORS = ["#30D158", "#0A84FF", "#AF52DE", "#FF9F0A"];

interface Card {
  /** When it drops in, and what its "x s ago" counts from. */
  start: number;
  words: Word[];
  title: string;
  color: string;
}

interface CardLayout {
  rows: number[][];
  wordX: number[];
  texts: string[];
  title: string;
  h: number;
}

interface Layout {
  key: string;
  px: number;
  metaPx: number;
  lineH: number;
  padX: number;
  padY: number;
  icon: number;
  gap: number;
  colLeft: number;
  colW: number;
  textX: number;
  textW: number;
  /** Top of the newest card. */
  stackTop: number;
  /** Cards and ledges fade out past this line. */
  stackBottom: number;
  visible: number;
  clock: { px: number; y: number } | null;
  cards: CardLayout[];
}

interface Colors {
  dark: boolean;
  card: string;
  hairline: string;
  shadow: string;
  title: string;
  body: string;
  dim: string;
  time: string;
  clock: string;
}

const DARK: Colors = {
  dark: true,
  card: "rgba(40, 40, 44, 0.82)",
  hairline: "rgba(255, 255, 255, 0.14)",
  shadow: "rgba(0, 0, 0, 0.35)",
  title: "#FFFFFF",
  body: "rgba(255, 255, 255, 0.94)",
  dim: "rgba(255, 255, 255, 0.46)",
  time: "rgba(235, 235, 245, 0.6)",
  clock: "rgba(255, 255, 255, 0.96)",
};

const LIGHT: Colors = {
  dark: false,
  card: "rgba(255, 255, 255, 0.88)",
  hairline: "rgba(0, 0, 0, 0.08)",
  shadow: "rgba(0, 0, 0, 0.12)",
  title: "#000000",
  body: "#1C1C1E",
  dim: "rgba(28, 28, 30, 0.46)",
  time: "rgba(60, 60, 67, 0.6)",
  clock: "rgba(0, 0, 0, 0.86)",
};

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

const mmss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** A value from a per-depth table at a fractional depth. */
function atDepth(table: number[], d: number): number {
  const i = Math.max(0, Math.min(table.length - 1, Math.floor(d)));
  const j = Math.min(table.length - 1, i + 1);
  const f = clamp01(d - i);
  return table[i] + (table[j] - table[i]) * f;
}

/** "#rrggbb" mixed toward white by k. */
function lighten(hex: string, k: number): string {
  const n = parseInt(hex.slice(1, 7), 16);
  const mix = (c: number) => Math.round(c + (255 - c) * k);
  return `rgb(${mix((n >> 16) & 255)}, ${mix((n >> 8) & 255)}, ${mix(n & 255)})`;
}

function roundRect(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/** A rounded-square app icon with a white speech bubble, all vector (no emoji fonts). */
function drawAppIcon(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  color: string,
) {
  const grad = ctx.createLinearGradient(0, y, 0, y + s);
  grad.addColorStop(0, lighten(color, 0.18));
  grad.addColorStop(1, color);
  ctx.save();
  roundRect(ctx, x, y, s, s, s * 0.225);
  ctx.fillStyle = grad;
  ctx.fill();
  // A soft top sheen, as the system icons have.
  const sheen = ctx.createLinearGradient(0, y, 0, y + s);
  sheen.addColorStop(0, "rgba(255, 255, 255, 0.22)");
  sheen.addColorStop(0.55, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = sheen;
  ctx.fill();

  // The bubble: an ellipse with a little tail at the lower left.
  const cx = x + s * 0.5;
  const cy = y + s * 0.47;
  const rx = s * 0.31;
  const ry = s * 0.255;
  ctx.fillStyle = "#FFFFFF";
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx - rx * 0.62, cy + ry * 0.55);
  ctx.quadraticCurveTo(
    cx - rx * 0.66,
    cy + ry * 1.12,
    cx - rx * 0.98,
    cy + ry * 1.32,
  );
  ctx.quadraticCurveTo(
    cx - rx * 0.28,
    cy + ry * 1.28,
    cx - rx * 0.05,
    cy + ry * 0.86,
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * "Bildirim": the words as an iOS Lock Screen. Each line drops in at the top as a frosted
 * notification and pushes the older ones down a slot; they step back in opacity and scale and
 * keep a live "x s ago". Once more have come than fit, two tucked ledges peek out under the
 * last card, as a pile of notifications does. The newest card lights up word by word. Told-apart
 * speakers each get their own badge colour and their name as the sender. Everything is a
 * function of t.
 */
export class BildirimScene {
  private cards: Card[];
  private layout: Layout | null = null;
  private readonly tr: boolean;

  constructor(
    words: Word[],
    private W: number,
    private H: number,
    private lang: string,
    speakers: string[] | null = null,
  ) {
    this.tr = lang.startsWith("tr");
    const distinct = new Set<number>();
    for (const w of words) if (w.speaker !== undefined) distinct.add(w.speaker);
    const multi = !!speakers && speakers.length > 1 && distinct.size >= 2;
    const soloTitle =
      speakers && speakers.length === 1 && speakers[0]?.trim()
        ? speakers[0].trim()
        : this.tr
          ? "Mesajlar"
          : "Messages";

    const groups = buildCues(words, { gap: 0.9, maxDuration: 6, maxChars: 42 });

    if (W <= 560 && groups.length === 1 && words.length >= 4) {
      // The style picker's card: one sample line told as a little pile of three notifications.
      const ws = groups[0].words;
      const half = Math.ceil(ws.length / 2);
      const first = ws[0].start;
      const color = SPEAKER_COLORS[0];
      this.cards = [
        { start: first - 6, words: ws.slice(0, half), title: soloTitle, color },
        { start: first - 2, words: ws.slice(half), title: soloTitle, color },
        { start: first, words: ws, title: soloTitle, color },
      ];
      return;
    }

    this.cards = groups.map((g) => {
      if (multi) {
        const s = g.words[0].speaker ?? 0;
        const name = speakers?.[s]?.trim() || soloTitle;
        return {
          start: g.start,
          words: g.words,
          title: name,
          color: SPEAKER_COLORS[s % SPEAKER_COLORS.length],
        };
      }
      return {
        start: g.start,
        words: g.words,
        title: soloTitle,
        color: SPEAKER_COLORS[0],
      };
    });
  }

  draw(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    fontId: FontId,
    backdrop: KineticBackdrop,
    t: number,
  ): void {
    const { W } = this;
    const colors = pal.id === "krem" ? LIGHT : DARK;
    const picture = backdrop !== "stage";

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!picture) this.drawStage(ctx, pal, colors);

    const cards = this.cards;
    const font = fontById(fontId);
    const caps = !!font.capsOnly;
    const stack = captionStack(font.id);
    const bodyCss = (px: number) =>
      `${captionWeight(font, 450)} ${px}px ${stack}`;
    const titleCss = (px: number) =>
      `${captionWeight(font, 650)} ${px}px ${stack}`;
    const metaCss = (px: number) =>
      `${captionWeight(font, 400)} ${px}px ${stack}`;
    const L = this.layoutFor(ctx, font.id, bodyCss, caps);
    ctx.textBaseline = "alphabetic";

    const textShadow = (on: boolean, blur: number) => {
      if (on && picture) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = blur;
        ctx.shadowOffsetY = 0;
      } else {
        ctx.shadowColor = "transparent";
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }
    };

    // The lock screen clock.
    if (L.clock) {
      ctx.font = `${captionWeight(font, 600)} ${L.clock.px}px ${stack}`;
      ctx.textAlign = "center";
      ctx.fillStyle = colors.clock;
      textShadow(true, L.clock.px * 0.25);
      ctx.fillText(mmss(Math.max(0, t)), W / 2, L.clock.y);
      textShadow(false, 0);
    }

    if (!cards.length) {
      ctx.restore();
      return;
    }

    // The newest card that has dropped in.
    let a = -1;
    for (let lo = 0, hi = cards.length - 1; lo <= hi;) {
      const mid = (lo + hi) >> 1;
      if (cards[mid].start - ENTER_LEAD <= t) {
        a = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (a < 0) {
      ctx.restore();
      return;
    }
    const p = clamp01((t - (cards[a].start - ENTER_LEAD)) / ENTER_TIME);
    const push = easeInOutCubic(p);

    // Where each card's top sits below the stack's top: the newer cards' heights, the newest
    // growing in as it drops.
    const offsets: number[] = new Array(a + 1).fill(0);
    let acc = 0;
    for (let i = a - 1; i >= 0; i--) {
      acc += (L.cards[i + 1].h + L.gap) * (i + 1 === a ? push : 1);
      offsets[i] = acc;
    }

    // Place the visible pile, oldest first so newer cards sit on top.
    const N = L.visible;
    const placed: {
      i: number;
      top: number;
      s: number;
      alpha: number;
      entering: boolean;
    }[] = [];
    let lowest: { y: number; w: number; alpha: number } | null = null;
    for (let i = Math.max(0, a - N); i <= a; i++) {
      const cl = L.cards[i];
      const entering = i === a;
      const depth = entering ? 0 : a - i - 1 + push;
      let alpha = atDepth(DEPTH_ALPHA, depth);
      // The one leaving the bottom of the pile fades as it goes.
      if (depth > N - 1) alpha *= clamp01(N - depth);
      let top = L.stackTop + offsets[i];
      if (entering) {
        alpha *= easeOutCubic(clamp01(p * 1.6));
        top -= (1 - easeOutCubic(p)) * (cl.h * 0.55 + L.gap);
      }
      // Past the bottom of the screen: fade out.
      const over = top + cl.h - L.stackBottom;
      if (over > 0) alpha *= clamp01(1 - over / (cl.h * 0.6));
      if (alpha <= 0.003) continue;
      const s = entering
        ? 0.96 + 0.04 * easeOutBack(p)
        : atDepth(DEPTH_SCALE, depth);
      placed.push({ i, top, s, alpha, entering });
      if (depth <= N - 1 && over <= 0) {
        const bottom = top + cl.h * s;
        if (!lowest || bottom > lowest.y)
          lowest = { y: bottom, w: L.colW * s, alpha: entering ? 1 : alpha };
      }
    }

    // Stacked-deck ledges, tucked behind the lowest card, once notifications pile up.
    const piled = a >= 4 ? 1 : a === 3 ? push : 0;
    if (lowest && piled > 0) {
      const ledgeH = L.px * 0.36;
      const tall = L.px * 1.6;
      for (let k = 2; k >= 1; k--) {
        const inset = lowest.w * 0.05 * k;
        const lw = lowest.w - inset * 2;
        const lx = W / 2 - lw / 2;
        const ly = lowest.y + ledgeH * k - tall;
        if (ly + tall > L.stackBottom + L.px) continue;
        ctx.save();
        ctx.globalAlpha = piled * lowest.alpha * (k === 1 ? 0.7 : 0.42);
        roundRect(ctx, lx, ly, lw, tall, Math.min(tall / 2, L.px * 1.1));
        ctx.fillStyle = colors.card;
        ctx.shadowColor = colors.shadow;
        ctx.shadowBlur = L.px * 0.4;
        ctx.shadowOffsetY = L.px * 0.08;
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.lineWidth = Math.max(1, L.px * 0.03);
        ctx.strokeStyle = colors.hairline;
        ctx.stroke();
        ctx.restore();
      }
    }

    for (const c of placed) {
      ctx.save();
      ctx.globalAlpha = c.alpha;
      // Scale about the card's top centre.
      ctx.translate(W / 2, c.top);
      ctx.scale(c.s, c.s);
      ctx.translate(-W / 2, -c.top);
      this.drawCard(
        ctx,
        L,
        colors,
        cards[c.i],
        L.cards[c.i],
        c.top,
        c.entering,
        t,
        bodyCss,
        titleCss,
        metaCss,
        picture,
      );
      ctx.restore();
    }

    ctx.restore();
  }

  /** The stage ground: a deep midnight gradient, or a light frosted one on "krem". */
  private drawStage(
    ctx: OffscreenCanvasRenderingContext2D,
    pal: KineticPalette,
    colors: Colors,
  ) {
    const { W, H } = this;
    const g = ctx.createLinearGradient(0, 0, 0, H);
    if (colors.dark) {
      g.addColorStop(0, "#0B0F1A");
      g.addColorStop(1, "#161224");
    } else {
      g.addColorStop(0, "#F2F2F7");
      g.addColorStop(1, "#E5E5EA");
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    const r = Math.max(W, H) * 0.7;
    const glow = ctx.createRadialGradient(
      W / 2,
      H * 0.12,
      0,
      W / 2,
      H * 0.12,
      r,
    );
    glow.addColorStop(0, withAlpha(pal.bgGlow, colors.dark ? 0.75 : 0.5));
    glow.addColorStop(1, withAlpha(pal.bgGlow, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
  }

  private drawCard(
    ctx: OffscreenCanvasRenderingContext2D,
    L: Layout,
    colors: Colors,
    card: Card,
    cl: CardLayout,
    top: number,
    live: boolean,
    t: number,
    bodyCss: (px: number) => string,
    titleCss: (px: number) => string,
    metaCss: (px: number) => string,
    picture: boolean,
  ) {
    const x = L.colLeft;
    const w = L.colW;
    const h = cl.h;
    const r = Math.min(h * 0.2, L.px * 1.25);

    // The frosted glass.
    roundRect(ctx, x, top, w, h, r);
    ctx.fillStyle = colors.card;
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = Math.min(28, L.px * (picture ? 1.1 : 0.8));
    ctx.shadowOffsetY = L.px * 0.18;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(1, L.px * 0.035);
    ctx.strokeStyle = colors.hairline;
    ctx.stroke();

    // The app icon, centred on the card's height.
    drawAppIcon(ctx, x + L.padX, top + (h - L.icon) / 2, L.icon, card.color);

    const contentH = L.metaPx * 1.3 + cl.rows.length * L.lineH;
    const cTop = top + (h - contentH) / 2;

    // Sender and timestamp.
    const titleY = cTop + L.metaPx * 0.98;
    const elapsed = t - card.start;
    const stamp = live ? (this.tr ? "şimdi" : "now") : this.ago(elapsed);
    ctx.font = metaCss(L.metaPx);
    ctx.textAlign = "right";
    ctx.fillStyle = colors.time;
    const stampW = ctx.measureText(stamp).width;
    ctx.fillText(stamp, x + w - L.padX, titleY);
    ctx.font = titleCss(L.metaPx);
    ctx.textAlign = "left";
    ctx.fillStyle = colors.title;
    let title = cl.title;
    const maxTitle = Math.max(0, L.textW - stampW - L.metaPx);
    if (ctx.measureText(title).width > maxTitle) {
      while (title.length > 1 && ctx.measureText(`${title}…`).width > maxTitle)
        title = title.slice(0, -1);
      title = `${title}…`;
    }
    ctx.fillText(title, L.textX, titleY);

    // The words: said ones full, the one being said a touch bolder, those to come dimmed.
    ctx.font = bodyCss(L.px);
    const ascent = L.px * 0.76;
    cl.rows.forEach((row, ri) => {
      const baseY =
        cTop + L.metaPx * 1.3 + ri * L.lineH + (L.lineH - L.px) / 2 + ascent;
      for (const wi of row) {
        const word = card.words[wi];
        const said = !live || word.start <= t;
        const text = cl.texts[wi];
        const wx = L.textX + cl.wordX[wi];
        ctx.fillStyle = said ? colors.body : colors.dim;
        ctx.fillText(text, wx, baseY);
        if (live && word.start <= t && t < word.end) {
          ctx.strokeStyle = colors.body;
          ctx.lineWidth = L.px * 0.04;
          ctx.strokeText(text, wx, baseY);
        }
      }
    });
  }

  private ago(elapsed: number): string {
    const s = Math.max(1, Math.floor(elapsed));
    if (s < 60) return this.tr ? `${s} sn önce` : `${s}s ago`;
    const m = Math.floor(s / 60);
    return this.tr ? `${m} dk önce` : `${m}m ago`;
  }

  /** Measures every card once per font (the canvas must hold it to measure). */
  private layoutFor(
    ctx: OffscreenCanvasRenderingContext2D,
    id: FontId,
    bodyCss: (px: number) => string,
    caps: boolean,
  ): Layout {
    const { W, H } = this;
    const short = Math.min(W, H);
    const aspect = W / H;
    const portrait = aspect < 0.85;
    const landscape = aspect > 1.2;
    const compact = W <= 560 && H <= 340;
    const colW = W * (portrait ? 0.88 : landscape ? 0.62 : 0.78);
    const px = Math.max(
      10,
      Math.round(
        portrait
          ? W * 0.042
          : landscape
            ? short * (compact ? 0.052 : 0.038)
            : W * 0.04,
      ),
    );
    const key = `${id}|${px}|${caps}|${W}x${H}`;
    if (this.layout && this.layout.key === key) return this.layout;

    const metaPx = Math.max(9, Math.round(px * 0.84));
    const lineH = px * 1.26;
    const padX = px * 0.8;
    const padY = px * (compact ? 0.55 : 0.7);
    const icon = px * (compact ? 1.9 : 2.2);
    const gap = px * (compact ? 0.32 : 0.42);
    const colLeft = (W - colW) / 2;
    const textX = colLeft + padX + icon + padX * 0.85;
    const textW = colLeft + colW - padX - textX;

    let clock: Layout["clock"] = null;
    let stackTop: number;
    if (compact) {
      stackTop = H * 0.07;
    } else if (portrait) {
      const cpx = Math.round(W * 0.19);
      clock = { px: cpx, y: H * 0.1 + cpx * 0.8 };
      stackTop = clock.y + cpx * 0.55;
    } else {
      const cpx = Math.round(short * (landscape ? 0.11 : 0.14));
      clock = { px: cpx, y: H * 0.05 + cpx * 0.8 };
      stackTop = clock.y + cpx * 0.38;
    }
    const stackBottom = H - Math.max(px * 0.8, H * 0.04);
    const visible = compact ? 3 : portrait ? 5 : 4;

    ctx.save();
    ctx.font = bodyCss(px);
    const space = ctx.measureText(" ").width;
    const cards = this.cards.map((c): CardLayout => {
      let texts = c.words.map((w) =>
        caps ? upperWord(w.text, this.lang) : w.text,
      );
      let widths = texts.map((tx) => ctx.measureText(tx).width);
      let rows = wrapWords(widths, space, textW);
      if (rows.length > MAX_LINES) {
        // Keep two lines: the overflow rows join the second, which is cut with an ellipsis.
        const keep = rows.slice(0, MAX_LINES);
        const lastRow = keep[MAX_LINES - 1];
        const lastIdx = lastRow[lastRow.length - 1];
        texts = texts.slice();
        widths = widths.slice();
        texts[lastIdx] = `${texts[lastIdx]}…`;
        widths[lastIdx] = ctx.measureText(texts[lastIdx]).width;
        rows = keep;
      }
      const wordX: number[] = new Array(texts.length).fill(0);
      for (const row of rows) {
        let x = 0;
        row.forEach((wi, k) => {
          if (k) x += space;
          wordX[wi] = x;
          x += widths[wi];
        });
      }
      const title = caps ? upperWord(c.title, this.lang) : c.title;
      const contentH = metaPx * 1.3 + rows.length * lineH;
      const h = Math.max(icon, contentH) + padY * 2;
      return { rows, wordX, texts, title, h };
    });
    ctx.restore();

    this.layout = {
      key,
      px,
      metaPx,
      lineH,
      padX,
      padY,
      icon,
      gap,
      colLeft,
      colW,
      textX,
      textW,
      stackTop,
      stackBottom,
      visible,
      clock,
      cards,
    };
    return this.layout;
  }

  destroy(): void {
    this.cards = [];
    this.layout = null;
  }
}
