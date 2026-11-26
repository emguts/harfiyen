import type { Word } from "../engine";
import { buildCues, cueText, type Cue } from "./cues";
import { stamp } from "./format";
import { groupPos } from "./lineStyle";

/** Split a cue into at most two balanced lines for subtitles. */
export function twoLines(text: string, max = 42): string {
  if (text.length <= max) return text;
  const mid = text.length / 2;
  let best = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === " " && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  }
  return best < 0 ? text : `${text.slice(0, best)}\n${text.slice(best + 1)}`;
}

/** Cues break where the speaker changes, so a cue has one. */
const speakerOf = (c: Cue) => c.words[0]?.speaker;

/**
 * The name before a cue's text where its speaker takes over from another; "" otherwise.
 * `speakers` (here and below): the speakers' names, when they were told apart (the words carry `speaker`).
 */
export function lead(cues: Cue[], i: number, speakers?: string[]): string {
  const s = speakerOf(cues[i]);
  if (!speakers || s === undefined || (i > 0 && speakerOf(cues[i - 1]) === s)) return "";
  return `${speakers[s]}: `;
}

/**
 * A cue's text in at most two rows: where a word carries `br` (a break placed by hand) when one does,
 * else balanced by twoLines. `prefix` (a speaker's name) goes before the first row.
 */
export function cueRows(c: Cue, prefix = ""): string {
  const at = c.words.findIndex((w, k) => k > 0 && w.br);
  if (at < 0) return twoLines(prefix + cueText(c));
  const join = (ws: Word[]) => ws.map((w) => w.text).join(" ");
  return `${prefix}${join(c.words.slice(0, at))}\n${join(c.words.slice(at))}`;
}

/** A cue as subtitle files write it: the speaker's name where it changes, in at most two rows. */
export const cueBody = (cues: Cue[], i: number, speakers?: string[]) => cueRows(cues[i], lead(cues, i, speakers));

/**
 * `body` (a cue's text from cueBody) with `wrap` applied to each of the cue's words; the speaker's
 * name before them is passed through `esc` only.
 */
function styleWords(body: string, c: Cue, wrap: (text: string, w: Word) => string, esc = (s: string) => s): string {
  const parts = body.split(/([ \n])/);
  const skip = Math.ceil(parts.length / 2) - c.words.length;
  let n = 0;
  return parts
    .map((p, k) => {
      if (k % 2) return p;
      const i = n++ - skip;
      return i >= 0 && c.words[i] ? wrap(esc(p), c.words[i]) : esc(p);
    })
    .join("");
}

/** SRT tags most players read: {\an8} for a line placed on top, {\an5} in the middle; <font color> for colour. */
const SRT_ALIGN = { top: "{\\an8}", middle: "{\\an5}", bottom: "" };

export function toSrt(cues: Cue[], speakers?: string[]): string {
  return cues
    .map((c, i) => {
      const pos = groupPos(c.words);
      const body = styleWords(cueBody(cues, i, speakers), c, (t, w) => (w.color ? `<font color="${w.color}">${t}</font>` : t));
      return `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${pos ? SRT_ALIGN[pos] : ""}${body}\n`;
    })
    .join("\n");
}

/** Speakers go in WebVTT's voice tag, on every cue: players show or style it as they like. */
export function toVtt(cues: Cue[], speakers?: string[]): string {
  const voice = (c: Cue) => {
    const s = speakerOf(c);
    return speakers && s !== undefined ? `<v ${speakers[s].replace(/[<>&]/g, "")}>` : "";
  };
  // A line placed by hand sits where WebVTT's line setting puts it.
  const line = (c: Cue) => {
    const pos = groupPos(c.words);
    return pos === "top" ? " line:8%" : pos === "middle" ? " line:50%" : "";
  };
  const body = cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}${line(c)}\n${voice(c)}${cueRows(c)}\n`).join("\n");
  return `WEBVTT\n\n${body}`;
}

/** Plain text, one paragraph per longer pause (or speaker). */
export function toText(words: Word[], speakers?: string[]): string {
  const cues = buildCues(words, { gap: 1.5, maxDuration: Infinity, maxChars: Infinity });
  return cues.map((c, i) => lead(cues, i, speakers) + cueText(c)).join("\n\n");
}

export function toJson(words: Word[], meta: Record<string, unknown>, speakers?: string[]): string {
  const r = (x: number) => Math.round(x * 100) / 100;
  return JSON.stringify(
    {
      ...meta,
      ...(speakers && { speakers }),
      words: words.map((w) => ({
        text: w.text,
        start: r(w.start),
        end: r(w.end),
        ...(speakers && w.speaker !== undefined && { speaker: speakers[w.speaker] }),
      })),
    },
    null,
    2,
  );
}

export function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** YouTube's SBV: "H:MM:SS.mmm,H:MM:SS.mmm". */
export function toSbv(cues: Cue[], speakers?: string[]): string {
  const t = (sec: number) => stamp(sec, ".").replace(/^0/, "");
  return cues.map((c, i) => `${t(c.start)},${t(c.end)}\n${cueBody(cues, i, speakers)}\n`).join("\n");
}

/** LRC: one line per cue, "[mm:ss.xx]text" (a line ends where the next starts). */
export function toLrc(cues: Cue[], speakers?: string[]): string {
  const cs = (sec: number) => {
    const n = Math.max(0, Math.round(sec * 100));
    const p = (x: number) => String(x).padStart(2, "0");
    return `[${p(Math.floor(n / 6000))}:${p(Math.floor(n / 100) % 60)}.${p(n % 100)}]`;
  };
  return cues.map((c, i) => `${cs(c.start)}${cueBody(cues, i, speakers).replace(/\n/g, " ")}`).join("\n") + "\n";
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Minimal TTML 1.0. */
export function toTtml(cues: Cue[], speakers?: string[], lang = "tr"): string {
  const ps = cues.map(
    (c, i) =>
      `      <p begin="${stamp(c.start, ".")}" end="${stamp(c.end, ".")}">${cueBody(cues, i, speakers).split("\n").map(xml).join("<br/>")}</p>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="${xml(lang)}">\n  <body>\n    <div>\n${ps.join("\n")}\n    </div>\n  </body>\n</tt>\n`;
}

/** How ASS captions look; derived from the caption settings. */
export interface AssStyle {
  font: string;
  /** In pixels of the frame below. */
  size: number;
  /** The video frame the script is laid out on (PlayResX/Y); 1920×1080 when unknown. */
  width?: number;
  height?: number;
  /** "#rrggbb" */
  color: string;
  outline: string;
  bold: boolean;
  position: "bottom" | "middle" | "top";
}

export const DEFAULT_ASS_STYLE: AssStyle = { font: "Arial", size: 56, color: "#ffffff", outline: "#000000", bold: true, position: "bottom" };

/** "#rrggbb" (or "#rgb") as ASS's &H00BBGGRR. */
const assColor = (hex: string) => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = [...h].map((x) => x + x).join("");
  if (!/^[0-9a-f]{6}$/i.test(h)) h = "ffffff";
  return `&H00${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
};

export function toAss(cues: Cue[], speakers?: string[], style: AssStyle = DEFAULT_ASS_STYLE): string {
  const t = (sec: number) => {
    const n = Math.max(0, Math.round(sec * 100));
    const p = (x: number) => String(x).padStart(2, "0");
    return `${Math.floor(n / 360000)}:${p(Math.floor(n / 6000) % 60)}:${p(Math.floor(n / 100) % 60)}.${p(n % 100)}`;
  };
  const align = { bottom: 2, middle: 5, top: 8 }[style.position];
  const sty = [
    "Default", style.font.replace(/,/g, " "), Math.round(style.size), assColor(style.color), assColor(style.color), assColor(style.outline),
    "&H80000000", style.bold ? -1 : 0, 0, 0, 0, 100, 100, 0, 0, 1, Math.max(1, Math.round(style.size / 18)), 0, align, 60, 60, 60, 1,
  ].join(",");
  const ALIGN = { bottom: 2, middle: 5, top: 8 };
  // ASS's inline colour is BGR without the alpha; a word's own colour ends by going back to the style's.
  const inline = (hex: string) => `&H${assColor(hex).slice(4)}&`;
  const events = cues.map((c, i) => {
    const pos = groupPos(c.words);
    const an = pos && pos !== style.position ? `{\\an${ALIGN[pos]}}` : "";
    const body = styleWords(
      cueBody(cues, i, speakers),
      c,
      (txt, w) => (w.color ? `{\\c${inline(w.color)}}${txt}{\\c${inline(style.color)}}` : txt),
      (s) => s.replace(/[{}]/g, (b) => `\\${b}`),
    ).replace(/\n/g, "\\N");
    return `Dialogue: 0,${t(c.start)},${t(c.end)},Default,,0,0,0,,${an}${body}`;
  });
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${Math.round(style.width ?? 1920)}`,
    `PlayResY: ${Math.round(style.height ?? 1080)}`,
    "WrapStyle: 0",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: ${sty}`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
    "",
  ].join("\n");
}
