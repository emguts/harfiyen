// Editing tools: edit_words, cut_words, bleep_words, find_replace, find_text, shift_timing, retime_words, edit_translation, apply_numbers, punctuate, undo, history.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { clearBleeps, toggleWordsBleep } from "../../../src/lib/bleep";
import {
  DEFAULT_JUMP_CUT,
  findCuts,
  isFiller,
  keptLength,
  keptParts,
  restoreAllCuts,
  toggleGapCut,
  toggleWordsCut,
  wordGap,
} from "../../../src/lib/cuts";
import { replaceRange } from "../../../src/lib/edit";
import { findMatches, replaceMatches } from "../../../src/lib/find";
import { clock } from "../../../src/lib/format";
import { writeNumbers } from "../../../src/lib/numbers";
import { retime, shiftAll, shiftSpan } from "../../../src/lib/timing";
import { punctuate } from "../pipeline";
import * as store from "../transcript";
import { Background, CutRangeSchema, effectiveLang, fail, heavy, Language, pickWordIndices, preview, render, summary, text, type Extra } from "./common";

export function registerEditingTools(server: McpServer) {
  server.registerTool(
    "edit_words",
    {
      title: "Kelimeleri düzelt",
      description:
        "get_transcript lines çıktısındaki [ilk..son] aralığındaki kelimeleri verilen metinle değiştirir; değişmeyen kelimelerin zamanı korunur. Yazım hatası düzeltmek içindir; videodan kelime, cümle veya bölüm kesmek için cut_words kullanılmalı.",
      inputSchema: { id: z.string(), first: z.number().int().min(0), count: z.number().int().min(1), text: z.string() },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (a.first >= t.words.length) throw new Error(`Kelime sırası ${a.first} aralık dışında (0..${t.words.length - 1}).`);
        store.checkpoint(t, `edit_words ${a.first}..${a.first + a.count - 1}`);
        t.words = replaceRange(t.words, a.first, a.count, a.text);
        store.save(t);
        return text(`Güncellendi. ${summary(t)}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "cut_words",
    {
      title: "Metinden kurgu (kelime, bölüm, boşluk ve çoklu klip kes)",
      description:
        "Metinden kurgu. Kelimeler silinmez, kesik işaretlenir (lines'ta ~kelime~); render_captions/export_transcript onları tek geçişte atlar. " +
        "mode: cut aralıkları çıkarır; keep_only yalnız aralıkları tutar (birden çok bölümden özet klip, ör. Reels); restore geri getirir; reset bütün kesimleri sıfırlar. " +
        "fillers dolgu seslerini, silences min_gap'ten uzun sessizlikleri, gap_before belirli kelimelerin önündeki sessizliği kısaltır. undo ile geri alınır.",
      inputSchema: {
        id: z.string(),
        mode: z.enum(["cut", "keep_only", "restore", "reset"]).default("cut"),
        ranges: z.array(CutRangeSchema).optional().describe("first/last/count ya da start/end"),
        fillers: z.boolean().optional().describe("false geri alır"),
        silences: z.boolean().optional().describe("false geri alır"),
        min_gap: z.number().min(0.2).default(0.6).describe("Saniye"),
        gap_before: z.array(z.number().int().min(0)).optional().describe("Kelime sıraları"),
        pad: z.number().min(0).default(0.15).describe("keep_only'de iki uçta pay, saniye"),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (!t.words.length) throw new Error("Transkriptte kelime yok.");
        const maxTime = t.duration || (t.words.at(-1)?.end ?? 0);
        const jc = { ...DEFAULT_JUMP_CUT, on: false, gap: a.min_gap, pad: a.pad };

        if (a.mode === "reset") {
          store.checkpoint(t, "cut_words (sıfırla)");
          t.words = restoreAllCuts(t.words);
          store.save(t);
          return text(`Tüm el kesimleri sıfırlandı.\n${summary(t)}`);
        }

        const picked = pickWordIndices(t.words, a.ranges);
        if (a.mode === "keep_only" && !picked.size) {
          throw new Error("keep_only için en az bir kelime aralığı (ranges) seçilmeli.");
        }
        for (const idx of a.gap_before ?? []) {
          if (idx < 0 || idx >= t.words.length) {
            throw new Error(`gap_before kelime sırası ${idx} geçersiz (0..${t.words.length - 1}).`);
          }
        }

        store.checkpoint(t, `cut_words (${a.mode})`);
        let next = t.words.slice();

        if (a.mode === "keep_only") {
          const sorted = [...picked].sort((x, y) => x - y);
          const firstIdx = sorted[0];
          const lastIdx = sorted[sorted.length - 1];
          const spanStart = Math.max(0, next[firstIdx].start - a.pad);
          const spanEnd = Math.min(maxTime, next[lastIdx].end + a.pad);
          t.range = spanStart <= 0.01 && spanEnd >= maxTime - 0.01 ? undefined : { start: Math.round(spanStart * 1000) / 1000, end: Math.round(spanEnd * 1000) / 1000 };
          next = next.map((w, i) => {
            const { cut: _, ...rest } = w;
            return picked.has(i) ? rest : { ...rest, cut: true };
          });
        } else if (picked.size) {
          next = toggleWordsCut(next, [...picked], jc, a.mode === "cut");
        }

        if (a.fillers !== undefined) {
          const fillerIndices: number[] = [];
          next.forEach((w, i) => {
            if (isFiller(w.text)) fillerIndices.push(i);
          });
          next = toggleWordsCut(next, fillerIndices, jc, a.fillers);
        }

        if (a.silences !== undefined) {
          const spanStart = t.range?.start ?? 0;
          const gapIndices: number[] = [];
          next.forEach((_, i) => {
            if (wordGap(next, i, spanStart) >= a.min_gap - 1e-6) gapIndices.push(i);
          });
          for (const idx of gapIndices) next = toggleGapCut(next, idx, jc, a.silences);
        }

        if (a.gap_before?.length) {
          const cutGap = a.mode !== "restore";
          for (const idx of a.gap_before) next = toggleGapCut(next, idx, jc, cutGap);
        }

        t.words = next;
        store.save(t);

        const span = t.range ?? { start: 0, end: maxTime };
        const cuts = findCuts(t.words, span, jc, new Float32Array(0));
        const parts = keptParts(span, cuts);
        const outLen = keptLength(parts);
        const partsText = parts.map((p) => `${clock(p.start)}–${clock(p.end)} (${(p.end - p.start).toFixed(1)}s)`).join(", ");
        return text(`${summary(t)}\nTutulan parçalar (${parts.length} parça, çıktı süresi ${outLen.toFixed(1)} sn): ${partsText}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bleep_words",
    {
      title: "Kelime bip'le (sansür)",
      description:
        "Kelimelerin sesini bip ile değiştirir; kelimeler kalır, bip'li işaretlenir (lines'ta ♪kelime♪). render_captions sesi bip'ler ve altyazıda gizler (censor); export_transcript da maskeler. " +
        "mode: add (ranges ve/ya da words), remove, reset. Çeviri altyazısı maskelenmez. undo ile geri alınır.",
      inputSchema: {
        id: z.string(),
        mode: z.enum(["add", "remove", "reset"]).default("add"),
        ranges: z.array(CutRangeSchema).optional(),
        words: z.array(z.string()).optional().describe("Bütün transkriptte eşleşen kelime ya da ifadeler (harf büyüklüğüne bakmaz)"),
        whole_word: z.boolean().default(true),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (!t.words.length) throw new Error("Transkriptte kelime yok.");
        if (a.mode === "reset") {
          store.checkpoint(t, "bleep_words (sıfırla)");
          t.words = clearBleeps(t.words);
          store.save(t);
          return text(`Tüm bip'ler kaldırıldı.\n${summary(t)}`);
        }
        const picked = pickWordIndices(t.words, a.ranges);
        const missing: string[] = [];
        for (const q of a.words ?? []) {
          const found = findMatches(t.words, q, a.whole_word, effectiveLang(t));
          if (!found.length) missing.push(q);
          for (const m of found) for (let i = m.first; i <= m.last; i++) picked.add(i);
        }
        if (!picked.size) throw new Error(`Bip'lenecek kelime seçilmedi${missing.length ? ` ("${missing.join('", "')}" bulunamadı)` : ""}; ranges ya da words verilmeli.`);
        store.checkpoint(t, `bleep_words (${a.mode})`);
        t.words = toggleWordsBleep(t.words, [...picked], a.mode === "add");
        store.save(t);
        const list = [...picked].sort((x, y) => x - y).slice(0, 20).map((i) => `[${i}] ${t.words[i].text}`).join(", ");
        const more = picked.size > 20 ? ` … (+${picked.size - 20})` : "";
        const cutNote = [...picked].some((i) => t.words[i].cut) ? "\nNot: Seçilenlerin bir kısmı kesik (cut_words); videoda olmadıkları için bip duyulmaz." : "";
        return text(
          `${picked.size} kelime ${a.mode === "add" ? "bip'lendi" : "bip'ten çıkarıldı"}: ${list}${more}` +
            `${missing.length ? `\nBulunamadı: ${missing.join(", ")}` : ""}${cutNote}\n${summary(t)}`,
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "find_replace",
    {
      title: "Bul ve değiştir",
      description: "Yanlış tanınan bir kelimeyi ya da ismi bütün transkriptte (ya da çeviride) düzeltir. Büyük/küçük harfe bakmaz. Önce find_text ile nerede olduğuna bakılabilir.",
      inputSchema: {
        id: z.string(),
        query: z.string(),
        replacement: z.string(),
        whole_word: z.boolean().default(false),
        language: Language,
        dry_run: z.boolean().default(false).describe("true: yalnızca kaç eşleşme olduğunu söyler"),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const tr = a.language === "translation";
        if (tr && !t.translation) throw new Error("Bu transkriptin çevirisi yok.");
        const words = tr ? t.translation!.words : t.words;
        const lang = tr ? t.translation!.lang : effectiveLang(t);
        const matches = findMatches(words, a.query, a.whole_word, lang);
        if (!a.dry_run && matches.length) {
          store.checkpoint(t, `find_replace "${a.query}" → "${a.replacement}"${tr ? " (çeviri)" : ""}`);
          const next = replaceMatches(words, matches, a.replacement, lang);
          if (tr) t.translation = { ...t.translation!, words: next };
          else t.words = next;
          store.save(t);
        }
        return text(`${matches.length} eşleşme${a.dry_run || !matches.length ? "" : " değiştirildi"}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "find_text",
    {
      title: "Metinde ara",
      description: "Bir kelimeyi ya da ifadeyi transkriptte (ya da çeviride) arar; her eşleşmenin kelime aralığını, zamanını ve çevresindeki metni listeler. edit_words ve retime_words bu aralıklarla çalışır.",
      inputSchema: { id: z.string(), query: z.string(), whole_word: z.boolean().default(false), language: Language, limit: z.number().int().min(1).max(200).default(50) },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const tr = a.language === "translation";
        if (tr && !t.translation) throw new Error("Bu transkriptin çevirisi yok.");
        const words = tr ? t.translation!.words : t.words;
        const found = findMatches(words, a.query, a.whole_word, tr ? t.translation!.lang : effectiveLang(t));
        const lines = found.slice(0, a.limit).map((m) => {
          const around = words.slice(Math.max(0, m.first - 3), m.last + 4).map((w) => w.text).join(" ");
          return `[${m.first}..${m.last}] ${clock(words[m.first].start)}  …${around}…`;
        });
        return text(`${found.length} eşleşme${found.length > a.limit ? ` (ilk ${a.limit} gösteriliyor)` : ""}.${lines.length ? `\n${lines.join("\n")}` : ""}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "shift_timing",
    {
      title: "Zamanı kaydır",
      description: "Bütün altyazıyı (çevirisiyle birlikte) verilen saniye kadar öne (−) ya da geriye (+) alır.",
      inputSchema: { id: z.string(), seconds: z.number() },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        store.checkpoint(t, `shift_timing ${a.seconds} sn`);
        t.words = shiftAll(t.words, a.seconds);
        if (t.translation) t.translation = { ...t.translation, words: shiftAll(t.translation.words, a.seconds) };
        store.save(t);
        return text(`${a.seconds} sn kaydırıldı.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "retime_words",
    {
      title: "Kelime zamanını düzelt",
      description:
        "Bir satırın ya da tek kelimenin zamanını değiştirir (get_transcript lines ya da find_text'teki [ilk..son] aralığıyla). Ya yeni start ve end saniyesi verilir, ya da shift ile olduğu gibi öne (−) ya da geriye (+) kaydırılır. Zamanlar önceki ve sonraki kelimeleri geçmez; bitişik kelime aradaki sınırla birlikte uzar ya da kısalır.",
      inputSchema: {
        id: z.string(),
        first: z.number().int().min(0),
        count: z.number().int().min(1).default(1),
        start: z.number().min(0).optional().describe("Yeni başlangıç, saniye"),
        end: z.number().min(0).optional().describe("Yeni bitiş, saniye"),
        shift: z.number().optional().describe("Süresini değiştirmeden kaydır, saniye"),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (a.first + a.count > t.words.length) throw new Error(`Aralık ${a.first}..${a.first + a.count - 1} dışarıda (0..${t.words.length - 1}).`);
        if (a.shift === undefined && a.start === undefined && a.end === undefined) throw new Error("start, end ya da shift verilmeli.");
        const w0 = t.words[a.first];
        const w1 = t.words[a.first + a.count - 1];
        store.checkpoint(t, `retime_words ${a.first}..${a.first + a.count - 1}`);
        t.words = a.shift !== undefined ? shiftSpan(t.words, a.first, a.count, a.shift) : retime(t.words, a.first, a.count, a.start ?? w0.start, a.end ?? w1.end);
        store.save(t);
        const n0 = t.words[a.first];
        const n1 = t.words[a.first + a.count - 1];
        return text(`${w0.start.toFixed(2)}–${w1.end.toFixed(2)} → ${n0.start.toFixed(2)}–${n1.end.toFixed(2)} sn`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "edit_translation",
    {
      title: "Çeviriyi düzelt",
      description: "get_transcript'in language=translation çıktısındaki [ilk..son] aralığındaki çeviri kelimelerini verilen metinle değiştirir. Boş metin siler.",
      inputSchema: { id: z.string(), first: z.number().int().min(0), count: z.number().int().min(1), text: z.string() },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (!t.translation) throw new Error("Bu transkriptin çevirisi yok.");
        if (a.first >= t.translation.words.length) throw new Error(`Kelime sırası ${a.first} aralık dışında (0..${t.translation.words.length - 1}).`);
        store.checkpoint(t, `edit_translation ${a.first}..${a.first + a.count - 1}`);
        t.translation = { ...t.translation, words: replaceRange(t.translation.words, a.first, a.count, a.text) };
        store.save(t);
        return text(`Güncellendi. ${summary(t)}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "apply_numbers",
    {
      title: "Sayı yazımı",
      description: "Transkriptteki sayıları seçilen biçimde yazar: rule (1–9 yazıyla, 10 ve üstü rakamla, TDK'ya göre), all (hepsi rakamla) ya da keep (dokunma). Metni düzelttikten sonra yeniden uygulamak için. Yalnızca Türkçe transkriptte çalışır.",
      inputSchema: { id: z.string(), mode: z.enum(["rule", "all", "keep"]).default("rule") },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        if (effectiveLang(t) !== "tr") throw new Error("Sayı kuralları Türkçe transkript içindir.");
        store.checkpoint(t, `apply_numbers ${a.mode}`);
        const next = writeNumbers(t.words, a.mode);
        t.words = next;
        store.save(t);
        return text(`${a.mode}: ${next.length} kelime.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "punctuate",
    {
      title: "Noktalama ve büyük harf",
      description: "Transkripti yeniden noktalar ve büyük harfle yazar (Seda'nın formatter modeliyle), sonra sayıları yazar. Metni elle düzelttikten sonra ya da noktalamasız kalmış bir transkriptte kullanılır. Yalnızca Türkçe transkriptte çalışır.",
      inputSchema: { id: z.string(), numbers: z.enum(["rule", "all", "keep"]).default("rule"), background: Background },
    },
    (a, extra) =>
      heavy("punctuate", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        if (effectiveLang(t) !== "tr") throw new Error("Noktalama modeli Türkçe içindir.");
        report(0, "noktalama modeli yükleniyor");
        const written = await punctuate(t.words, report);
        store.checkpoint(t, "punctuate");
        t.words = writeNumbers(written, a.numbers);
        store.save(t);
        return `Noktalandı. ${summary(t)}\n${preview(render(t, "lines", "transcript"))}`;
      }),
  );

  server.registerTool(
    "undo",
    {
      title: "Geri al",
      description: "Transkriptteki son düzenlemeyi (ya da son steps düzenlemeyi) geri alır: kelimeler, zamanlar, çeviri ve konuşmacılar önceki hâline döner. Son 20 düzenleme saklanır.",
      inputSchema: { id: z.string(), steps: z.number().int().min(1).max(20).default(1) },
    },
    async (a) => {
      try {
        const labels = store.undo(a.id, a.steps);
        return text(`Geri alındı: ${labels.join(", ")}\n${summary(store.load(a.id))}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "history",
    {
      title: "Düzenleme geçmişi",
      description: "Geri alınabilecek düzenlemeleri, en yenisi önce, listeler.",
      inputSchema: { id: z.string() },
    },
    async (a) => {
      const h = store.history(a.id);
      return text(h.length ? h.map((x, i) => `${i + 1}. ${x.label}  (${x.at.slice(0, 19).replace("T", " ")})`).join("\n") : "Geri alınacak bir düzenleme yok.");
    },
  );
}
