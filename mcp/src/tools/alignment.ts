// Alignment, translation, and jump-cut planning tools: align_text, translate, plan_jump_cut.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Word } from "../../../src/engine";
import type { MtLang } from "../../../src/engine/languages";
import { alignText, diagnoseCues, placeByLines, type AlignWarning } from "../../../src/lib/align";
import { clock } from "../../../src/lib/format";
import { sourceKey } from "../../../src/lib/translation";
import { alignAudioSpans, planCuts, translate, type WhisperId } from "../pipeline";
import * as store from "../transcript";
import { Background, fail, heavy, MT_CODES, preview, render, summary, text, type Extra } from "./common";

/** Summarizes unmatched (interpolated) words from alignText so callers can inspect them in one step. */
function unmatchedReport(words: Word[], anchored: boolean[]): string {
  const misses: { line: number; time: string; words: string[] }[] = [];
  let lineNo = 1;
  let cur: { line: number; time: string; words: string[] } | null = null;
  let totalMisses = 0;
  for (let i = 0; i < words.length; i++) {
    if (i > 0 && words[i].cue) {
      lineNo++;
      cur = null;
    }
    if (!anchored[i]) {
      totalMisses++;
      if (!cur || cur.line !== lineNo) {
        cur = { line: lineNo, time: clock(words[i].start), words: [] };
        misses.push(cur);
      }
      cur.words.push(words[i].text);
    }
  }
  if (!totalMisses) return "";
  const shown = misses.slice(0, 15).map((m) => `  - ${m.time} (satır ${m.line}): ${m.words.map((w) => `"${w}"`).join(", ")}`);
  const extra = misses.length > 15 ? `\n  … (+${misses.length - 15} satır daha)` : "";
  return `\nTahmin edilen (eşleşmeyen) kelimeler (${totalMisses}):\n${shown.join("\n")}${extra}`;
}

/** Formats alignment repair/gap diagnostics so callers spot collapsed cues or silent sections immediately. */
function warningReport(warnings: AlignWarning[]): string {
  if (!warnings.length) return "";
  const shown = warnings.slice(0, 15).map((w) => `  - [${w.kind}] ${clock(w.start)}–${clock(w.end)}: ${w.message}`);
  const extra = warnings.length > 15 ? `\n  … (+${warnings.length - 15} uyarı daha)` : "";
  return `\nUyarılar (${warnings.length}):\n${shown.join("\n")}${extra}`;
}

const JumpCutShape = {
  gap: z.number().min(0.1).default(0.6).describe("Kesilecek en kısa sessizlik, saniye"),
  pad: z.number().min(0).default(0.15).describe("Konuşmanın iki yanında kalan sessizlik, saniye"),
  fillers: z.boolean().default(true).describe("\"ııı\", \"eee\", \"hmm\" gibi dolgu sesleri de kes"),
};

export function registerAlignmentTools(server: McpServer) {
  server.registerTool(
    "align_text",
    {
      title: "Metni sese hizala",
      description:
        "Doğru metni (şarkı sözü, konuşma metni, satır satır çeviri) transkriptin zamanlarına yerleştirir. " +
        "align: kelimeleri dökümle hizalar, yeni transkript açar (refine=true Whisper ile seste ince ayar yapar). lines: her satırı mevcut altyazı satırına bire bir koyar (satır sayısı eşit olmalı); as_translation ile çeviri olarak kaydeder.",
      inputSchema: {
        id: z.string(),
        text: z.string(),
        mode: z.enum(["align", "lines"]).default("align"),
        lines: z.boolean().optional().describe("Her metin satırı bir altyazı satırı (align'da varsayılan false)"),
        as_translation: z.enum(MT_CODES).optional().describe("Yalnız lines modunda"),
        refine: z.boolean().default(false).describe("Yalnız align modunda"),
        model: z.enum(["whisper-turbo", "whisper-turbo-q4"]).optional().describe("refine için"),
        vocals: z.boolean().optional().describe("refine için vokal ayırma"),
        background: Background,
      },
    },
    async (a, extra) => {
      try {
        if (a.as_translation && a.mode !== "lines") {
          throw new Error("as_translation yalnızca mode='lines' ile kullanılabilir.");
        }
        if (a.as_translation && a.refine) {
          throw new Error("as_translation ile refine birlikte kullanılamaz.");
        }
        if (a.mode === "lines" && a.refine) {
          throw new Error("refine yalnızca mode='align' ile kullanılabilir.");
        }
        if (a.mode === "lines") {
          const t = store.load(a.id);
          const keepLines = a.lines ?? true;
          const placed = placeByLines(t.words, a.text, { lines: keepLines });
          const diags = warningReport(diagnoseCues(placed));
          if (a.as_translation) {
            store.checkpoint(t, `align_text (çeviri ${a.as_translation})`);
            t.translation = { lang: a.as_translation as MtLang, source: sourceKey(t.words), words: placed };
            store.save(t);
            return text(`Çeviri yerleştirildi (${a.as_translation}, ${placed.length} kelime).\n${summary(t)}${diags}`);
          }
          const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: placed, speakers: undefined, translation: undefined });
          return text(`${summary(out)}\n${placed.length} kelime mevcut satırların zamanlarına bire bir yerleştirildi.${diags}`);
        }
        const keepLines = a.lines ?? false;
        if (!a.refine) {
          const t = store.load(a.id);
          const timed = alignText(t.words, a.text, { lines: keepLines });
          const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: timed.words, speakers: undefined, translation: undefined });
          return text(`${summary(out)}\n${timed.anchored.filter(Boolean).length}/${timed.words.length} kelime dökümle eşleşti.${unmatchedReport(timed.words, timed.anchored)}${warningReport(timed.warnings ?? [])}`);
        }
        return await heavy("align_text", extra as unknown as Extra, a.background, async (report) => {
          const t = store.load(a.id);
          const timed = alignText(t.words, a.text, { lines: keepLines });
          const refined = await alignAudioSpans(t, timed, { model: a.model as WhisperId | undefined, vocals: a.vocals }, report);
          const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: refined, speakers: undefined, translation: undefined });
          const diags = [...(timed.warnings ?? []).filter((w) => w.kind === "stretched_clamped" || w.kind === "intra_line_jump"), ...diagnoseCues(refined, timed.anchored)];
          return `${summary(out)}\n${timed.anchored.filter(Boolean).length}/${timed.words.length} kelime dökümle eşleşti; sesle ince ayar uygulandı.${unmatchedReport(refined, timed.anchored)}${warningReport(diags)}`;
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "translate",
    {
      title: "Çevir",
      description:
        "Transkripti cümle cümle çevirir; her cümle aslının zamanında kalır. Diller: tr, en, de, fr, es, ru. Hedef verilmezse İngilizceye (İngilizce transkript Türkçeye) çevrilir. İngilizce olmayan çiftler (örn. Almanca → Türkçe) İngilizce üzerinden iki adımda çevrilir, bu yüzden daha yavaş ve biraz daha az doğrudur.",
      inputSchema: { id: z.string(), target: z.enum(MT_CODES).optional().describe("Hedef dil (tr, en, de, fr, es, ru); verilmezse İngilizce, İngilizce transkriptte Türkçe"), background: Background },
    },
    (a, extra) =>
      heavy("translate", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        store.checkpoint(t, "translate");
        t.translation = await translate(t, report, a.target as MtLang | undefined);
        store.save(t);
        return `Çeviri hazır (${t.translation.lang}).\n${preview(render(t, "lines", "translation"))}`;
      }),
  );

  server.registerTool(
    "plan_jump_cut",
    {
      title: "Boşluk kesme planı",
      description: "Kelimeler arasındaki uzun sessizlikleri ve dolgu seslerini bulur; dosyanın zamanlarıyla kesilecek aralıkları listeler. Dosyaya dokunmaz.",
      inputSchema: { id: z.string(), ...JumpCutShape, background: Background },
    },
    (a, extra) =>
      heavy("plan_jump_cut", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        report(0, "ses okunuyor");
        const cuts = await planCuts(t, a);
        const total = cuts.reduce((s, c) => s + (c.end - c.start), 0);
        return `${cuts.length} kesim, toplam ${total.toFixed(1)} sn.\n${cuts.map((c) => `${c.start.toFixed(2)}–${c.end.toFixed(2)}`).join("\n")}`;
      }),
  );
}
