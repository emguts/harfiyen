// Pure ASS subtitle file generator for the ffmpeg/libass render path.

import type { Word } from "../../src/engine";
import { buildCues, SUBTITLE_RULES } from "../../src/lib/cues";
import { hasDottedI } from "../../src/lib/lang";

export type CaptionStyle = "klasik" | "sade" | "karaoke" | "akis" | "odak" | "vurgu" | "pop" | "netles" | "tek-kelime";
export type Aspect = "9:16" | "4:5" | "1:1" | "16:9";
export type Position = "alt" | "orta" | "ust";
export type CropPosition = "orta" | "sol" | "sag" | "ust" | "alt";

export const CROP_CENTER: Record<CropPosition, { cx: number; cy: number }> = {
  orta: { cx: 0.5, cy: 0.5 },
  sol: { cx: 0, cy: 0.5 },
  sag: { cx: 1, cy: 0.5 },
  ust: { cx: 0.5, cy: 0 },
  alt: { cx: 0.5, cy: 1 },
};

export interface CaptionOptions {
  style: CaptionStyle;
  font: string;
  /** Bold cut; false for single-weight display fonts (Anton, Bangers...), which libass would smear. */
  bold?: boolean;
  /** Slanted text (the font's italic cut where libass finds one). */
  italic?: boolean;
  /** Space between letters in em (negative: tighter). */
  tracking?: number;
  /** Uppercase captions (locale-aware: dotted İ for Turkish/Azerbaijani); missing: on for all-caps fonts in dotted-i languages. */
  uppercase?: boolean;
  /** Language code for casing rules (e.g. "tr", "en"); defaults to "tr". */
  lang?: string;
  /**
   * Text size as a share of the frame height, times the style's own scale (the big styles are bigger). With
   * `sizeBasis: "short"` it is the web app's size: a share of the shorter side, final as it is.
   */
  size: number;
  sizeBasis?: "short";
  /** Missing: the style's own (the one-word styles in the middle, the rest at the bottom). */
  position?: Position;
  /** Bottom margin as a share of frame height when position is "alt". Missing: 0.07. */
  bottomMargin?: number;
  /** What the text stands on; missing: a box for klasik, an outline for the rest. */
  background?: "box" | "outline" | "shadow";
  /** "#RRGGBB" */
  color: string;
  accent: string;
}

export const DEFAULT_CAPTIONS: CaptionOptions = {
  style: "sade",
  font: "Montserrat",
  size: 0.045,
  color: "#FFFFFF",
  accent: "#FFD400",
};

/** "#RRGGBB" as ASS's &HAABBGGRR (alpha 00 is opaque). */
const assColor = (hex: string, alpha = 0) => {
  const h = hex.replace("#", "").padEnd(6, "0");
  const a = alpha.toString(16).padStart(2, "0").toUpperCase();
  return `&H${a}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
};

const clock = (t: number) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};

const escape = (s: string, upper = false, lang = "tr") => {
  const t = s.replace(/[{}\\]/g, "").replace(/\n/g, " ");
  return upper ? (hasDottedI(lang) ? t.toLocaleUpperCase("tr-TR") : t.toLocaleUpperCase("en-US")) : t;
};

/** Where a long line breaks into two balanced ones: the index of the first word of the second line, or -1. */
function breakAt(words: string[], max = 42): number {
  const text = words.join(" ");
  if (text.length <= max || words.length < 2) return -1;
  let best = 1;
  let bestGap = Infinity;
  let at = 0;
  for (let i = 0; i < words.length - 1; i++) {
    at += words[i].length + 1;
    const gap = Math.abs(at - text.length / 2);
    if (gap < bestGap) [best, bestGap] = [i + 1, gap];
  }
  return best;
}

/** A word that "Sesle vurgula" picked (set before the jump cut moves its time). */
export type CaptionWord = Word & { loud?: true };

/** Styles that show one word at a time and the size they are drawn at, against the plain styles' 1. */
const SCALE: Partial<Record<CaptionStyle, number>> = { "tek-kelime": 2, netles: 2, pop: 1.7 };
/** Words per screen for the styles that group them; the rest show a whole caption line. */
const GROUP: Partial<Record<CaptionStyle, number>> = { "tek-kelime": 1, netles: 1, pop: 3 };
const CENTERED = new Set<CaptionStyle>(["tek-kelime", "netles", "pop"]);
/** Styles drawn as one event per word, each showing the line so far. */
const PER_WORD = new Set<CaptionStyle>(["akis", "odak", "vurgu", "pop", "netles", "tek-kelime"]);

/** The ASS file for words at output time on a w x h frame. Optional `secondary` draws a second language line stacked above (or below when top-aligned). */
export function toAss(
  words: CaptionWord[],
  speakers: string[] | undefined,
  w: number,
  h: number,
  o: CaptionOptions,
  secondaryTrack?: { words: CaptionWord[]; lang?: string },
): string {
  const px = o.sizeBasis === "short" ? Math.round(Math.min(w, h) * o.size) : Math.round(h * o.size * (SCALE[o.style] ?? 1));
  const align = { alt: 2, orta: 5, ust: 8 }[o.position ?? (CENTERED.has(o.style) ? "orta" : "alt")];
  const margin = Math.round(h * (align === 2 && o.bottomMargin !== undefined ? o.bottomMargin : 0.07));
  const background = o.background ?? (o.style === "klasik" ? "box" : "outline");
  const box = background === "box";
  // Karaoke fills from the secondary to the primary colour.
  const primary = o.style === "karaoke" ? assColor(o.accent) : assColor(o.color);
  const secondary = o.style === "karaoke" ? assColor(o.color) : assColor(o.accent);
  // A shadow without an outline is a soft dark halo; an outline is solid.
  const outline = box ? assColor("#000000", 0x66) : background === "shadow" ? assColor("#000000", 0x99) : assColor("#000000");
  const border = box ? Math.round(px * 0.35) : background === "shadow" ? Math.max(2, Math.round(px * 0.05)) : Math.max(2, Math.round(px * 0.08));
  const shadow = box ? 0 : background === "shadow" ? Math.max(2, Math.round(px * 0.07)) : Math.max(1, Math.round(px * 0.04));
  const black = assColor("#000000");
  const base = assColor(o.color);
  // How many characters fit a line: a bold letter is about 0.6 of the text height wide, and the margins take 12%.
  const perLine = Math.max(12, Math.floor((w * 0.88) / (px * 0.6)));
  const lead = (i: number, cues: ReturnType<typeof buildCues>) => {
    const s = cues[i].words[0]?.speaker;
    return speakers && s !== undefined && (i === 0 || cues[i - 1].words[0]?.speaker !== s) ? `${speakers[s]}: ` : "";
  };

  const events: string[] = [];
  const event = (start: number, end: number, text: string) =>
    events.push(`Dialogue: 0,${clock(start)},${clock(end)},Default,,0,0,0,,${text}`);

  /** A louder word is bigger and, where the style allows, in the accent colour. */
  const loudOn = (x: CaptionWord) =>
    x.loud ? `{\\fscx120\\fscy120${o.style === "karaoke" || o.style === "vurgu" ? "" : `\\1c${assColor(o.accent)}`}}` : "";
  const loudOff = (x: CaptionWord) =>
    x.loud ? `{\\fscx100\\fscy100${o.style === "karaoke" || o.style === "vurgu" ? "" : `\\1c${primary}`}}` : "";

  // What a word does when it is the one being said, in a line of `kind`.
  const entrance = (kind: CaptionStyle): string => {
    switch (kind) {
      case "akis":
        return "{\\alpha&HFF&\\t(0,140,\\alpha&H00&)}";
      case "odak":
      case "netles":
        return "{\\blur14\\alpha&HFF&\\t(0,170,\\blur0\\alpha&H00&)}";
      case "pop":
        return "{\\fscx55\\fscy55\\t(0,90,\\fscx122\\fscy122)\\t(90,190,\\fscx100\\fscy100)}";
      default:
        return "";
    }
  };

  /** The caption `c` as it looks while word `k` is being said (styles with one event per word). */
  const lang = o.lang ?? "tr";
  const frame = (c: { words: CaptionWord[] }, k: number, lines: boolean): string => {
    const texts = c.words.map((x) => escape(x.text, o.uppercase, lang));
    const brk = lines ? breakAt(texts, perLine) : -1;
    return c.words
      .map((x, j) => {
        let pre = "";
        let post = "";
        if (o.style === "akis" || o.style === "odak" || o.style === "pop") {
          if (j > k) pre = "{\\alpha&HFF&}";
          else if (j === k) pre = entrance(o.style);
        } else if (o.style === "netles") {
          pre = entrance("netles");
        } else if (o.style === "vurgu" && j === k) {
          pre = `{\\1c${assColor("#111111")}\\3c${assColor(o.accent)}\\bord${Math.max(3, Math.round(px * 0.2))}}`;
          post = `{\\1c${base}\\3c${black}\\bord${border}}`;
        }
        const sep = j === 0 ? "" : j === brk ? "\\N" : " ";
        return `${sep}${pre}${loudOn(x)}${texts[j]}${loudOff(x)}${post}`;
      })
      .join("");
  };

  const cues = buildCues(words, { ...SUBTITLE_RULES, maxChars: perLine * 2 }) as { start: number; end: number; first: number; words: CaptionWord[] }[];
  if (PER_WORD.has(o.style)) {
    const size = GROUP[o.style];
    cues.forEach((c, i) => {
      // Styles that group words show 1-3 at a time; the others show the whole caption line.
      const groups = size ? Array.from({ length: Math.ceil(c.words.length / size) }, (_, g) => c.words.slice(g * size, (g + 1) * size)) : [c.words];
      groups.forEach((g, gi) => {
        const groupEnd = size ? Math.min(g[g.length - 1].end + 0.15, groups[gi + 1]?.[0].start ?? c.end + 0.15) : c.end;
        const name = size ? "" : lead(i, cues);
        g.forEach((x, k) => {
          const end = g[k + 1]?.start ?? groupEnd;
          // tek-kelime has no entrance: it only shows the word.
          event(x.start, end, name + (o.style === "tek-kelime" ? `${loudOn(x)}${escape(x.text, o.uppercase, lang)}` : frame({ words: g }, k, !size)));
        });
      });
    });
  } else {
    cues.forEach((c, i) => {
      const texts = c.words.map((x) => escape(x.text, o.uppercase, lang));
      let text: string;
      if (o.style === "karaoke") {
        // \kf in centiseconds per word; the gap before a word belongs to the word before it.
        text = c.words
          .map((x, k) => {
            const until = c.words[k + 1]?.start ?? x.end;
            return `{\\kf${Math.max(1, Math.round((until - x.start) * 100))}}${loudOn(x)}${texts[k]}${loudOff(x)}`;
          })
          .join(" ");
      } else {
        const brk = breakAt(texts, perLine);
        text = c.words.map((x, j) => `${j === 0 ? "" : j === brk ? "\\N" : " "}${loudOn(x)}${texts[j]}${loudOff(x)}`).join("");
      }
      event(c.start, c.end, lead(i, cues) + text);
    });
  }
  const secPx = Math.max(16, Math.round(px * 0.78));
  const secMargin = margin + Math.round(px * 2.4);
  const secAlign = align === 5 ? 8 : align;
  const secStyleLine = secondaryTrack?.words.length
    ? `\nStyle: Secondary,${o.font},${secPx},${assColor("#E5E7EB")},${assColor("#E5E7EB")},${outline},${assColor("#000000", 0x80)},0,${o.italic ? -1 : 0},0,0,100,100,${((o.tracking ?? 0) * secPx).toFixed(2)},0,${box ? 3 : 1},${Math.max(1, Math.round(border * 0.85))},${shadow},${secAlign},${Math.round(w * 0.06)},${Math.round(w * 0.06)},${secAlign === 8 && align === 5 ? Math.round(h * 0.34) : secMargin},1`
    : "";
  if (secondaryTrack?.words.length) {
    const secLang = secondaryTrack.lang ?? "en";
    const secPerLine = Math.max(14, Math.floor((w * 0.88) / (secPx * 0.56)));
    const secCues = buildCues(secondaryTrack.words, { ...SUBTITLE_RULES, maxChars: secPerLine * 2 }) as { start: number; end: number; words: CaptionWord[] }[];
    for (const c of secCues) {
      const texts = c.words.map((x) => escape(x.text, o.uppercase, secLang));
      const brk = breakAt(texts, secPerLine);
      const line = texts.map((t, j) => `${j === 0 ? "" : j === brk ? "\\N" : " "}${t}`).join("");
      events.push(`Dialogue: 0,${clock(c.start)},${clock(c.end)},Secondary,,0,0,0,,${line}`);
    }
  }
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${o.font},${px},${primary},${secondary},${outline},${assColor("#000000", 0x80)},${o.bold ? -1 : 0},${o.italic ? -1 : 0},0,0,100,100,${((o.tracking ?? 0) * px).toFixed(2)},0,${box ? 3 : 1},${border},${shadow},${align},${Math.round(w * 0.06)},${Math.round(w * 0.06)},${margin},1${secStyleLine}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`;
}
