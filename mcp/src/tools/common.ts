// Shared MCP tool helpers, formatting utilities, and Zod schemas.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import type { Word } from "../../../src/engine";
import { censorWords, type Censor } from "../../../src/lib/bleep";
import { buildCues, importedCues, SUBTITLE_RULES } from "../../../src/lib/cues";
import { DEFAULT_JUMP_CUT, findCuts, keptLength, keptParts, wordGap, wordsThrough } from "../../../src/lib/cuts";
import { toJson, toSrt, toText, toVtt } from "../../../src/lib/exporters";
import { clock } from "../../../src/lib/format";
import { labelWords } from "../../../src/lib/speakers";
import { sourceKey } from "../../../src/lib/translation";
import { wordsIn } from "../../../src/lib/trim";
import * as jobs from "../jobs";
import { MT_LANGS, transcriptLang } from "../lang";
import type { Transcript } from "../transcript";

export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
export const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
export const abs = (p: string) => resolve(p.replace(/^~(?=[/\\]|$)/, homedir()));
export const effectiveLang = (t: Transcript) => transcriptLang(t.lang, t.detectedLang);

export type Extra = {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification: (n: never) => Promise<void>;
};

/** Runs heavy work as a job: waits for it, sending progress to the client, or hands back the job id. */
export async function heavy(
  tool: string,
  extra: Extra,
  background: boolean | undefined,
  work: (report: jobs.Report) => Promise<string>,
) {
  let last = 0;
  const token = extra._meta?.progressToken;
  const { job, done } = jobs.start(tool, work, (j) => {
    const now = Date.now();
    if (token === undefined || now - last < 1000) return;
    last = now;
    void extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: Math.round(j.progress * 100), total: 100, message: j.message },
      } as never)
      .catch(() => {});
  });
  if (background) return text(`İş başlatıldı: ${job.id}. İlerlemesi job_status ile sorulabilir, cancel_job ile durdurulabilir.`);
  const onAbort = () => jobs.cancel(job.id);
  extra.signal?.addEventListener("abort", onAbort, { once: true });
  const finished = await done.finally(() => extra.signal?.removeEventListener("abort", onAbort));
  if (finished.state === "cancelled") return fail(jobs.CANCELLED);
  return finished.state === "error" ? fail(finished.error) : text(finished.result ?? "");
}

export const view = (t: Transcript, language: "transcript" | "translation" = "transcript"): Word[] => {
  if (language === "translation") {
    if (!t.translation) throw new Error("Bu transkriptin çevirisi yok; önce translate çalıştırılmalı.");
    return labelWords(t.translation.words, t.speakers);
  }
  return labelWords(t.words, t.speakers);
};

/** The translation was made from other words than the transcript has now (the app says the same). */
export const stale = (t: Transcript) => !!t.translation && t.translation.source !== sourceKey(t.words);

export const summary = (t: Transcript) => {
  const inSpan = t.range ? wordsIn(t.words, t.range).length : t.words.length;
  const words = t.range && inSpan !== t.words.length ? `${inSpan}/${t.words.length} kelime` : `${t.words.length} kelime`;
  const cutCount = t.words.filter((w) => w.cut).length;
  const gapCount = t.words.filter((w) => w.cutGap).length;
  const cuts = cutCount || gapCount ? ` (${[cutCount && `${cutCount} kelime kesik`, gapCount && `${gapCount} boşluk kısaltıldı`].filter(Boolean).join(", ")})` : "";
  const bleepCount = t.words.filter((w) => w.bleep).length;
  const bleeps = bleepCount ? ` (${bleepCount} kelime bip'li)` : "";
  const span = t.range ? `  ${clock(t.range.start)}–${clock(t.range.end)}/${clock(t.duration)}` : `  ${clock(t.duration)}`;
  const langLabel = t.lang === "auto" ? (t.detectedLang ? `auto→${t.detectedLang}` : "auto") : t.lang;
  const mode = t.music ? (t.vocals ? "  müzik+vokal" : "  müzik") : "";
  return (
    `${t.id}  ${t.name}  ${words}${cuts}${bleeps}${span}  ${langLabel}${mode}${t.model ? `  ${t.model}` : ""}` +
    `${t.translation ? (stale(t) ? "  çeviri eski" : "  çeviri var") : ""}${t.speakers ? `  ${t.speakers.names.length} konuşmacı` : ""}`
  );
};

export function render(t: Transcript, format: "lines" | "text" | "srt" | "vtt" | "json", language: "transcript" | "translation", full = false): string {
  const all = view(t, language);
  const range = full ? null : (t.range ?? null);
  const names = t.speakers?.names;
  if (format === "lines") {
    // Word indices stay the whole transcript's so edit_words, cut_words and retime_words can address them.
    const spanStart = range?.start ?? 0;
    const cues = importedCues(all) ?? buildCues(all, SUBTITLE_RULES);
    return cues
      .filter((c) => !range || (c.end > range.start && c.start < range.end))
      .map((c) => {
        const textParts = c.words.map((w, i) => {
          const idx = c.first + i;
          const g = wordGap(all, idx, spanStart);
          const gapNote =
            g >= 0.6 || w.cutGap !== undefined
              ? `${w.cutGap ? `[~⏸ ${g.toFixed(1)}s~] ` : `[⏸ ${g.toFixed(1)}s] `}`
              : "";
          const wordText = w.cut ? `~${w.text}~` : w.bleep ? `♪${w.text}♪` : w.text;
          return `${gapNote}${wordText}`;
        });
        return `[${c.first}..${c.first + c.words.length - 1}] ${clock(c.start)} ${textParts.join(" ")}`;
      })
      .join("\n");
  }
  const span = range ?? { start: 0, end: t.duration || (all.at(-1)?.end ?? 0) };
  const hasCuts = !full && t.words.some((w) => w.cut === true || w.cutGap === true);
  const cuts = hasCuts ? findCuts(t.words, span, { ...DEFAULT_JUMP_CUT, on: false }, new Float32Array(0)) : [];
  const words = cuts.length ? wordsThrough(all, span, cuts) : wordsIn(all, range, true);
  const duration = cuts.length ? keptLength(keptParts(span, cuts)) : range ? range.end - range.start : t.duration;
  // Bleeped words come out as the project's captions show them (stars unless it says otherwise); the translation has no flags.
  const censor = ((t.app?.settings as { censor?: Censor } | undefined)?.censor ?? "stars") as Censor;
  const shown = language === "translation" ? words : censorWords(words, censor, false);
  const cues = () => importedCues(shown) ?? buildCues(shown, SUBTITLE_RULES);
  switch (format) {
    case "srt":
      return toSrt(cues(), names);
    case "vtt":
      return toVtt(cues(), names);
    case "text":
      return toText(shown, names);
    case "json":
      return toJson(shown, { id: t.id, name: t.name, lang: language === "translation" ? t.translation?.lang : effectiveLang(t), duration }, names);
  }
}

/** The export JSON (words as objects, indented) as one line with each word an array: a third of the size for the model. */
export function compactJson(json: string): string {
  const { words, ...meta } = JSON.parse(json) as { words: { text: string; start: number; end: number; speaker?: string }[] };
  return JSON.stringify({ ...meta, words: words.map((w) => (w.speaker === undefined ? [w.text, w.start, w.end] : [w.text, w.start, w.end, w.speaker])) });
}

/** The first lines of a transcript after a tool changed it: enough to check the result; the rest is a get_transcript away. */
const PREVIEW_LINES = 15;
export function preview(lines: string): string {
  const all = lines.split("\n");
  return all.length <= PREVIEW_LINES ? lines : `${all.slice(0, PREVIEW_LINES).join("\n")}\n… ${all.length - PREVIEW_LINES} satır daha (get_transcript)`;
}

export const trimmed = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} karakter daha var; max_chars artırılabilir)` : s;

export const Format = z.enum(["lines", "text", "srt", "vtt", "json"]);
export const MT_CODES = MT_LANGS as unknown as [string, ...string[]];
export const Language = z.enum(["transcript", "translation"]).default("transcript");
export const Background = z.boolean().optional().describe("true: iş arka planda sürer, job_status ile sorulur");

export const CutRangeSchema = z.object({
  first: z.number().int().min(0).optional().describe("Kelime sırası (0'dan)"),
  last: z.number().int().min(0).optional().describe("Dahil"),
  count: z.number().int().min(1).optional().describe("last yerine"),
  start: z.number().min(0).optional().describe("Saniye (sıra yerine)"),
  end: z.number().min(0).optional(),
});

export type WordRangeInput = z.infer<typeof CutRangeSchema>;

/** Resolves word-index or time ranges into a deduplicated Set of word indices (shared by cut_words and bleep_words). */
export function pickWordIndices(words: Word[], ranges: WordRangeInput[] | undefined): Set<number> {
  const picked = new Set<number>();
  for (const r of ranges ?? []) {
    if (r.first !== undefined) {
      const last = r.last ?? (r.count !== undefined ? r.first + r.count - 1 : r.first);
      if (r.first >= words.length || last >= words.length || last < r.first) {
        throw new Error(`Kelime aralığı ${r.first}..${last} geçersiz (0..${words.length - 1}).`);
      }
      for (let i = r.first; i <= last; i++) picked.add(i);
    } else if (r.start !== undefined && r.end !== undefined && r.end > r.start) {
      words.forEach((w, i) => {
        if (w.end > r.start! && w.start < r.end!) picked.add(i);
      });
    } else {
      throw new Error("Her aralıkta (first, last/count) ya da (start, end) verilmeli.");
    }
  }
  return picked;
}
