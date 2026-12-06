import type { Word } from "../engine";
import { T } from "../i18n";

/** Subtitle files that can be opened in place of a transcription. */
export const SUBTITLE_EXTS = [".srt", ".vtt", ".ass", ".ssa", ".sbv", ".lrc", ".ttml", ".dfxp"];

export const isSubtitle = (name: string) => SUBTITLE_EXTS.some((e) => name.toLowerCase().endsWith(e));

/** UTF-8, or Windows-1254 (Turkish) for files saved by older Windows tools. */
export async function readSubtitle(f: File): Promise<string> {
  const bytes = await f.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1254").decode(bytes);
  }
}

// "01:02:03,456" (SRT), "01:02:03.456" or "02:03.456" (VTT).
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})(?:[,.](\d{1,3}))?/;
const ARROW = new RegExp(`${TIME.source}\\s*-->\\s*${TIME.source}`);

const seconds = (h = "0", m: string, s: string, ms = "0") =>
  +h * 3600 + +m * 60 + +s + +ms.padEnd(3, "0") / 1000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Cue text without markup: VTT tags and timestamps, HTML tags, {\an8}-style codes, entities. */
const clean = (s: string) =>
  s
    .replace(/<[^>]*>/g, " ")
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, e: string) => ENTITIES[e])
    .replace(/&(lrm|rlm);|[‎‏]/g, "");

type RawCue = { start: number; end: number; text: string; pos?: Word["pos"] };

/** Where an {\anN} tag (numpad layout, in ASS and in many SRT files) puts the line; bottom is the default. */
const anPos = (s: string): Word["pos"] => {
  const n = +(s.match(/\{[^}]*\\an([1-9])/)?.[1] ?? 0);
  return n >= 7 ? "top" : n >= 4 ? "middle" : undefined;
};

/**
 * Words with times from cues. Each cue's words share its time in proportion
 * to their length; the first word of a cue is marked. Overlapping cues are
 * pushed back so words run forward. Throws when there is nothing to read.
 */
function cuesToWords(raw: RawCue[]): Word[] {
  // `br`: the token that starts the cue's second row, when the file broke it in two (or more) rows.
  const cues: { start: number; end: number; tokens: string[]; br: number; pos?: Word["pos"] }[] = [];
  for (const { start, end, text, pos } of raw) {
    // Dialogue dashes and music notes are not words.
    const rows = text
      .split("\n")
      .map((r) => r.split(/\s+/).filter((w) => w && !/^[-–—♪♫]+$/.test(w)))
      .filter((r) => r.length);
    const tokens = rows.flat();
    // A subtitle shows two rows: with more, the break kept is the one nearest the middle.
    let br = -1;
    if (rows.length > 1) {
      const half = tokens.join(" ").length / 2;
      let at = 0;
      let chars = 0;
      for (let r = 0; r < rows.length - 1; r++) {
        at += rows[r].length;
        chars += rows[r].join(" ").length + 1;
        if (br < 0 || Math.abs(chars - half) < Math.abs(tokens.slice(0, br).join(" ").length + 1 - half)) br = at;
      }
    }
    if (tokens.length && end > start) cues.push({ start, end, tokens, br, pos });
  }
  if (!cues.length) throw new Error(T.errors.noSubtitles);

  cues.sort((a, b) => a.start - b.start);
  const words: Word[] = [];
  let last = 0;
  for (const c of cues) {
    const lo = Math.max(c.start, last);
    const hi = Math.max(c.end, lo + 0.05 * c.tokens.length);
    const weights = c.tokens.map((w) => w.length + 1);
    const total = weights.reduce((x, y) => x + y, 0);
    let t = lo;
    c.tokens.forEach((text, i) => {
      // The last word ends exactly at the cue's end: summed shares drift by rounding, and a cue ending a
      // hair after the next one starts would read as an overlap.
      const end = i === c.tokens.length - 1 ? hi : t + ((hi - lo) * weights[i]) / total;
      const w: Word = { text, start: t, end };
      if (!i) w.cue = true;
      if (i === c.br) w.br = true;
      if (c.pos) w.pos = c.pos;
      words.push(w);
      t = end;
    });
    last = hi;
  }
  return words;
}

const norm = (text: string) => text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
const BLANK = /\n[ \t]*\n/;

function srtCues(text: string): RawCue[] {
  const out: RawCue[] = [];
  for (const block of norm(text).split(BLANK)) {
    const ls = block.split("\n");
    const at = ls.findIndex((l) => ARROW.test(l));
    if (at < 0) continue; // Header, NOTE, STYLE or a stray line.
    const t = ls[at].match(ARROW)!;
    const body = ls.slice(at + 1).join("\n");
    out.push({ start: seconds(t[1], t[2], t[3], t[4]), end: seconds(t[5], t[6], t[7], t[8]), text: clean(body), pos: anPos(body) });
  }
  return out;
}

// "0:00:01.000,0:00:03.000"
const SBV_ARROW = new RegExp(`^\\s*${TIME.source}\\s*,\\s*${TIME.source}\\s*$`);

function sbvCues(text: string): RawCue[] {
  const out: RawCue[] = [];
  for (const block of norm(text).split(BLANK)) {
    const ls = block.trim().split("\n");
    const t = ls[0]?.match(SBV_ARROW);
    if (t) out.push({ start: seconds(t[1], t[2], t[3], t[4]), end: seconds(t[5], t[6], t[7], t[8]), text: clean(ls.slice(1).join("\n")) });
  }
  return out;
}

/** "H:MM:SS.cc" of an ASS file. */
const assTime = (s: string) => {
  const m = s.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d+))?$/);
  return m ? seconds(m[1], m[2], m[3], m[4]) : NaN;
};

function assCues(text: string): RawCue[] {
  const out: RawCue[] = [];
  let events = false;
  let col = { start: 1, end: 2, text: 9, n: 10 };
  for (const line of norm(text).split("\n")) {
    const l = line.trim();
    if (/^\[.*\]$/.test(l)) events = /^\[events\]$/i.test(l);
    else if (!events) continue;
    else if (/^format:/i.test(l)) {
      const names = l.slice(7).split(",").map((n) => n.trim().toLowerCase());
      const at = (n: string, d: number) => (names.includes(n) ? names.indexOf(n) : d);
      col = { start: at("start", 1), end: at("end", 2), text: at("text", names.length - 1), n: names.length };
    } else if (/^dialogue:/i.test(l)) {
      // Text is the last column and may hold commas.
      const f = l.slice(9).split(",");
      const body = [...f.slice(0, col.n - 1), f.slice(col.n - 1).join(",")];
      const start = assTime(body[col.start] ?? "");
      const end = assTime(body[col.end] ?? "");
      const raw = body[col.text] ?? "";
      const t = raw.replace(/(?<!\\)\{[^}]*\}/g, "").replace(/\\N/g, "\n").replace(/\\[nh]/g, " ").replace(/\\([{}])/g, "$1");
      if (!isNaN(start) && !isNaN(end)) out.push({ start, end, text: t, pos: anPos(raw) });
    }
  }
  return out;
}

/** Lines "[mm:ss.xx]text", with several tags allowed; a line ends where the next starts. */
function lrcCues(text: string): RawCue[] {
  const stamps: { t: number; text: string }[] = [];
  for (const line of norm(text).split("\n")) {
    const tags = [...line.matchAll(/\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue; // Metadata such as [ar:...].
    const t = clean(line.replace(/\[[^\]]*\]/g, ""));
    for (const m of tags) stamps.push({ t: seconds("0", m[1], m[2], m[3]), text: t });
  }
  stamps.sort((a, b) => a.t - b.t);
  const out: RawCue[] = [];
  stamps.forEach((s, i) => {
    if (s.text.trim()) out.push({ start: s.t, end: i + 1 < stamps.length ? stamps[i + 1].t : s.t + 4, text: s.text });
  });
  return out;
}

/** TTML time: clock ("00:00:01.500", "00:00:01:12" frames) or offset ("12.5s", "1500ms"). */
function ttmlTime(v: string | null | undefined, fps: number): number | null {
  if (!v) return null;
  const s = v.trim();
  let m = s.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d+)|:(\d+)(?:\.\d+)?)?$/);
  if (m) return seconds(m[1], m[2], m[3], m[4]) + (m[5] ? +m[5] / fps : 0);
  m = s.match(/^(\d+(?:\.\d+)?)(h|ms|m|s|f|t)?$/);
  if (!m) return null;
  const unit = { h: 3600, m: 60, s: 1, ms: 0.001, f: 1 / fps, t: 1e-7 }[(m[2] ?? "s") as "h"];
  return +m[1] * unit;
}

function ttmlCues(text: string): RawCue[] {
  const fps = +(text.match(/ttp:frameRate\s*=\s*["'](\d+(?:\.\d+)?)/)?.[1] ?? 25) || 25;
  const ps: { attr: (n: string) => string | null; text: string }[] = [];
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const flat = (n: Node): string =>
      n.nodeType === 3 ? (n.textContent ?? "") : n.nodeName.replace(/^.*:/, "") === "br" ? "\n" : [...n.childNodes].map(flat).join("");
    if (!doc.getElementsByTagName("parsererror").length) {
      for (const p of Array.from(doc.getElementsByTagName("*")).filter((e) => e.localName === "p"))
        ps.push({ attr: (n) => p.getAttribute(n), text: flat(p) });
    }
  }
  if (!ps.length) {
    for (const m of text.matchAll(/<(?:\w+:)?p\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?p>/g)) {
      const attrs = m[1];
      ps.push({
        attr: (n) => attrs.match(new RegExp(`(?:^|\\s)(?:\\w+:)?${n}\\s*=\\s*["']([^"']*)["']`))?.[1] ?? null,
        text: m[2].replace(/<(?:\w+:)?br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""),
      });
    }
  }
  const out: RawCue[] = [];
  for (const p of ps) {
    const start = ttmlTime(p.attr("begin"), fps);
    const dur = ttmlTime(p.attr("dur"), fps);
    const end = ttmlTime(p.attr("end"), fps) ?? (start !== null && dur !== null ? start + dur : null);
    if (start !== null && end !== null) out.push({ start, end, text: clean(p.text) });
  }
  return out;
}

/**
 * Words with times from a subtitle file: SRT or VTT, and by the file name's
 * extension ASS/SSA, SBV, LRC, TTML/DFXP. Throws a readable message when the
 * file holds no cues.
 */
export function parseSubtitles(text: string, name = ""): Word[] {
  const ext = name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  const read =
    ext === ".ass" || ext === ".ssa" ? assCues
    : ext === ".sbv" ? sbvCues
    : ext === ".lrc" ? lrcCues
    : ext === ".ttml" || ext === ".dfxp" ? ttmlCues
    : srtCues;
  return cuesToWords(read(text));
}
