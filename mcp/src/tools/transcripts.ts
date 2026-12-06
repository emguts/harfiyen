// Transcript lifecycle & I/O tools: transcribe, import/export subtitles & projects, range, list, rename, delete, read.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { MtLang } from "../../../src/engine/languages";
import { clock } from "../../../src/lib/format";
import { parseSubtitles } from "../../../src/lib/subtitles";
import { sourceKey } from "../../../src/lib/translation";
import { readTerms } from "../../../src/lib/vocabulary";
import { probe } from "../audio";
import { removeDub } from "../dub";
import { isMtLang, LANG_CHOICES, SPEECH_CODES } from "../lang";
import { SPEECH_MODELS } from "../models";
import { METHODS, transcribe, waveformOf } from "../pipeline";
import { PROJECT_EXT, readProject, writeProject } from "../project";
import * as store from "../transcript";
import { abs, Background, compactJson, fail, Format, heavy, Language, MT_CODES, preview, render, stale, summary, text, trimmed, type Extra } from "./common";

export function registerTranscriptTools(server: McpServer) {
  server.registerTool(
    "transcribe",
    {
      title: "Yazıya dök",
      description:
        "Bir ses ya da video dosyasını kelime zamanlı yazıya döker. Seda çıktısına noktalama ve büyük harf eklenir, sayılar yazılır. Whisper 31+ dilde ve otomatik dil algılamayla (lang='auto'), ayrıca şarkılar için müzik modu (music) ve vokal ayırma (vocals) ile çalışır; CPU'da yavaştır (gerçek zamandan uzun sürebilir). Sonuç bir transkript kimliğidir; diğer araçlar onunla çalışır.",
      inputSchema: {
        file: z.string().describe("Ses ya da video dosyasının yolu"),
        model: z.enum(["seda", "mihu", "duyu", "whisper-turbo", "whisper-turbo-q4"]).default("seda").describe("seda ve mihu (hızlı, küçük) ile duyu yalnızca Türkçe; Whisper 31+ dilde, otomatik dilde ve müzik modunda çalışır"),
        lang: z.enum(LANG_CHOICES).default("tr").describe("auto ve Türkçe dışı diller yalnız Whisper"),
        accuracy: z.enum(["fast", "balanced", "best"]).default("best").describe("Yalnızca Seda: Hızlı, Dengeli, En doğru"),
        music: z.boolean().default(false).describe("Müzik modu (yalnızca Whisper): konuşma VAD'ını kapatarak şarkı sözlerini korur"),
        vocals: z.boolean().default(false).describe("Vokal ayırma (yalnızca Whisper; müzik modunu da açar): Mel-Band RoFormer ile şarkıdaki sesi çalgılardan ayırır"),
        start: z.number().min(0).optional().describe("Başlangıç, saniye"),
        end: z.number().min(0).optional().describe("Bitiş, saniye"),
        punctuate: z.boolean().default(true).describe("Noktalama ve büyük harf (Seda için)"),
        numbers: z.enum(["rule", "all", "keep"]).default("rule").describe("rule: 1–9 yazıyla, 10 ve üstü rakamla; all: hepsi rakam; keep: dokunma"),
        terms: z
          .array(
            z.object({
              text: z.string().describe('Yazılışı: "Losomatirid", "iPhone", "Özcan Çelik"'),
              heard: z.array(z.string()).optional().describe('Modelin yanlış yazdığı biçimler ("lo so ma tirit"); yazıya dökümden sonra text ile değiştirilir'),
            }),
          )
          .max(300)
          .optional()
          .describe(
            "Özel kelimeler: modelin bilmediği isim ve terimler. Model bunları beklenen kelime olarak alır; döküm bitince yanlış yazılışlar düzeltilir, Türkçede addan sonraki ek kesmeyle yazılır (Harfiyen'in). Projeye kaydedilir, export_project ile uygulamaya geçer",
          ),
        name: z.string().optional(),
        background: Background,
      },
    },
    (a, extra) =>
      heavy("transcribe", extra as unknown as Extra, a.background, async (report) => {
        const file = abs(a.file);
        const music = a.music || a.vocals;
        const vocals = a.vocals;
        const terms = readTerms(a.terms);
        const { words, duration, detectedLang, fixes } = await transcribe({ ...a, file, music, vocals, terms }, report);
        const t = store.create({
          name: a.name ?? basename(file, extname(file)),
          source: file,
          range: a.start !== undefined || a.end !== undefined ? { start: a.start ?? 0, end: Math.min(a.end ?? duration, duration) } : undefined,
          duration,
          model: SPEECH_MODELS[a.model].name,
          modelId: a.model,
          method: METHODS[a.accuracy],
          lang: a.lang,
          ...(detectedLang && { detectedLang }),
          ...(music && { music: true }),
          ...(music && vocals && { vocals: true }),
          words,
          ...(terms && { app: { terms } }),
        });
        const lines = render(t, "lines", "transcript");
        const note = terms ? `\nÖzel kelimeler: ${terms.length} kelime, ${fixes} yerde düzeltildi.` : "";
        return `${summary(t)}${note}\n\n${preview(lines)}`;
      }),
  );

  server.registerTool(
    "import_subtitles",
    {
      title: "SRT / VTT aç",
      description:
        "Hazır bir SRT ya da VTT dosyasını transkript olarak açar (satırlar ve zamanlar korunur). " +
        "into_id verilirse yeni transkript açmak yerine mevcut bir transkripte doğrudan çeviri (as_translation) olarak bağlar.",
      inputSchema: {
        path: z.string(),
        source: z.string().optional().describe("Altyazının ait olduğu video ya da ses dosyası"),
        lang: z.enum(SPEECH_CODES).default("tr"),
        into_id: z.string().optional().describe("Mevcut bir transkript kimliği: SRT/VTT'yi buna çeviri olarak bağlar"),
        as_translation: z.enum(MT_CODES).optional().describe("into_id ile kullanıldığında çeviri dili (tr, en, de, fr, es, ru); verilmezse lang kullanılır"),
      },
    },
    async (a) => {
      try {
        const bytes = readFileSync(abs(a.path));
        let content: string;
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          content = new TextDecoder("windows-1254").decode(bytes);
        }
        const words = parseSubtitles(content);
        if (a.into_id) {
          const targetLang = a.as_translation ?? (isMtLang(a.lang) ? a.lang : undefined);
          if (!targetLang) throw new Error(`as_translation dili desteklenmiyor (${a.lang}); tr, en, de, fr, es, ru olmalı.`);
          const t = store.load(a.into_id);
          store.checkpoint(t, `import_subtitles (çeviri ${targetLang})`);
          t.translation = { lang: targetLang as MtLang, source: sourceKey(t.words), words };
          store.save(t);
          return text(`SRT/VTT çeviri olarak eklendi (${targetLang}, ${words.length} kelime).\n${summary(t)}`);
        }
        if (a.as_translation) throw new Error("as_translation yalnızca into_id ile birlikte kullanılabilir.");
        const source = a.source ? abs(a.source) : undefined;
        const duration = source ? (await probe(source)).duration : (words.at(-1)?.end ?? 0);
        const t = store.create({ name: basename(a.path, extname(a.path)), source, duration, lang: a.lang, words, imported: basename(a.path) });
        return text(summary(t));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "import_project",
    {
      title: "Harfiyen projesi aç",
      description:
        "Web uygulamasında kaydedilmiş bir .harfiyen proje dosyasını transkript olarak açar: kelimeler, çeviri, konuşmacılar ve bölüm seçimi gelir. Medya dosyası projede yoktur; source verilmezse dosyanın yanında projenin kayıtlı medya adı aranır, bulunamazsa set_source ile verilir. Uygulamanın altyazı stili ve kadrajı saklanır, projeyi geri yazarken kaybolmaz.",
      inputSchema: {
        path: z.string().describe(".harfiyen dosyasının yolu"),
        source: z.string().optional().describe("Projenin ses ya da video dosyası"),
      },
    },
    async (a) => {
      try {
        const file = abs(a.path);
        const t = store.create(readProject(readFileSync(file, "utf8"), file, a.source ? abs(a.source) : undefined));
        const note = t.source ? "" : "\nMedya dosyası bulunamadı: konuşmacı ayırma, boşluk kesme ve video için set_source gerekir.";
        return text(`${summary(t)}${note}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "set_source",
    {
      title: "Medya dosyasını bağla",
      description: "Transkriptin ses ya da video dosyasını belirler (örneğin proje açılırken bulunamadıysa).",
      inputSchema: { id: z.string(), source: z.string() },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const file = abs(a.source);
        const info = await probe(file);
        if (!info.hasAudio) throw new Error("Bu dosyada ses kanalı yok.");
        t.source = file;
        t.duration = info.duration;
        store.save(t);
        return text(`Bağlandı: ${file} (${clock(info.duration)})`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "set_range",
    {
      title: "Bölüm seç",
      description:
        "Çalışılacak bölümü seçer (start/end saniye ya da first/last/count kelime sırası); render_captions, dub, plan_jump_cut, tell_speakers ve export_transcript yalnız onu işler. clear=true bütün dosyaya döner.",
      inputSchema: {
        id: z.string(),
        start: z.number().min(0).optional(),
        end: z.number().min(0).optional(),
        first: z.number().int().min(0).optional(),
        last: z.number().int().min(0).optional(),
        count: z.number().int().min(1).optional(),
        pad: z.number().min(0).default(0.15).describe("first ile iki uçta pay, saniye"),
        clear: z.boolean().default(false),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const max = t.duration || (t.words.at(-1)?.end ?? 0);
        if (a.clear) {
          if (!t.range) return text(`Zaten bütün dosya seçili (${clock(max)}).`);
          store.checkpoint(t, "set_range (tümü)");
          t.range = undefined;
          store.save(t);
          return text(`Bölüm seçimi kaldırıldı.\n${summary(t)}`);
        }
        let start = a.start;
        let end = a.end;
        if (a.first !== undefined) {
          if (!t.words.length) throw new Error("Transkriptte kelime yok.");
          const last = a.last ?? (a.count !== undefined ? a.first + a.count - 1 : a.first);
          if (a.first >= t.words.length || last >= t.words.length || last < a.first) {
            throw new Error(`Kelime aralığı ${a.first}..${last} geçersiz (0..${t.words.length - 1}).`);
          }
          start = start ?? Math.max(0, t.words[a.first].start - a.pad);
          end = end ?? Math.min(max, t.words[last].end + a.pad);
        }
        if (start === undefined && end === undefined) {
          throw new Error("start, end, first ya da clear=true verilmeli.");
        }
        const s = Math.max(0, start ?? t.range?.start ?? 0);
        const e = Math.min(max, end ?? t.range?.end ?? max);
        if (e <= s) throw new Error(`Bitiş (${e.toFixed(2)} sn) başlangıçtan (${s.toFixed(2)} sn) büyük olmalı.`);
        const whole = s <= 0.01 && e >= max - 0.01;
        const next = whole ? undefined : { start: Math.round(s * 1000) / 1000, end: Math.round(e * 1000) / 1000 };
        store.checkpoint(t, next ? `set_range ${clock(next.start)}–${clock(next.end)}` : "set_range (tümü)");
        t.range = next;
        store.save(t);
        const lines = render(t, "lines", "transcript");
        return text(`${summary(t)}${lines ? `\n\n${preview(lines)}` : ""}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "export_project",
    {
      title: "Harfiyen projesi olarak kaydet",
      description:
        "Transkripti web uygulamasının açabileceği bir .harfiyen proje dosyasına yazar. Medya dosyası projeye girmez; uygulamada projeyi açınca dosya yeniden bağlanır. Medya varsa ses dalgası ve aura verisi de hesaplanıp eklenir (bölüm seçilmiş transkriptlerde eklenmez).",
      inputSchema: {
        id: z.string(),
        output: z.string().describe(`Yazılacak dosyanın yolu (${PROJECT_EXT})`),
        waveform: z.boolean().default(true).describe("Medyadan dalga formu ve ses düzeyi hesapla"),
        background: Background,
      },
    },
    (a, extra) =>
      heavy("export_project", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        const out = abs(a.output.endsWith(PROJECT_EXT) ? a.output : a.output + PROJECT_EXT);
        const wave = a.waveform && t.source && !t.range ? await waveformOf(t.source, t.duration, report, Boolean(t.vocals)) : undefined;
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, writeProject(t, wave));
        return `Yazıldı: ${out}${wave ? "" : "\nDalga formu eklenmedi; uygulama medya bağlanınca kendisi okur."}`;
      }),
  );

  server.registerTool(
    "list_transcripts",
    { title: "Transkriptler", description: "Kayıtlı transkriptleri listeler.", inputSchema: {} },
    async () => text(store.list().map(summary).join("\n") || "Kayıtlı transkript yok."),
  );

  server.registerTool(
    "rename_transcript",
    {
      title: "Transkripti yeniden adlandır",
      description: "Transkriptin adını değiştirir (.harfiyen projesinde ve list_transcripts çıktısında görünür).",
      inputSchema: { id: z.string(), name: z.string().min(1) },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        t.name = a.name.trim();
        store.save(t);
        return text(summary(t));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "delete_transcript",
    {
      title: "Transkripti sil",
      description: "Kayıtlı bir transkripti, düzenleme geçmişini ve varsa seslendirme (dub) ses dosyasını diskten siler. Orijinal medya dosyasına dokunulmaz.",
      inputSchema: { id: z.string() },
    },
    async (a) => {
      try {
        const t = store.remove(a.id);
        removeDub(t.id);
        return text(`Silindi: ${t.id}  ${t.name}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_transcript",
    {
      title: "Transkripti oku",
      description:
        "Transkripti okur. lines (varsayılan, en ucuzu): satırlar [ilk..son] kelime sırası ve zamanıyla; edit_words, cut_words ve set_range bu sıralarla çalışır. json: words [metin, başlangıç, bitiş, konuşmacı?] dizileri. Bölüm seçiliyse yalnız onu verir (full=true hepsi).",
      inputSchema: {
        id: z.string(),
        format: Format.default("lines"),
        language: Language,
        full: z.boolean().default(false),
        max_chars: z.number().int().positive().default(20000),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const warn = a.language === "translation" && stale(t) ? "Not: Transkript çeviriden sonra değişti; çeviri eski. translate ile yenilenir.\n\n" : "";
        const out = render(t, a.format, a.language, a.full);
        return text(warn + trimmed(a.format === "json" ? compactJson(out) : out, a.max_chars));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "export_transcript",
    {
      title: "Dışa aktar",
      description: "Transkripti SRT, VTT, düz metin ya da kelime zamanlı JSON olarak dosyaya yazar. Bölüm seçiliyse (set_range) yalnızca o bölümü 0:00'dan başlayarak yazar; full=true bütün transkripti yazar.",
      inputSchema: {
        id: z.string(),
        format: z.enum(["srt", "vtt", "text", "json"]),
        language: Language,
        full: z.boolean().default(false).describe("true: bölüm seçimi olsa bile bütün transkripti yazar"),
        output: z.string().describe("Yazılacak dosyanın yolu"),
      },
    },
    async (a) => {
      try {
        const t = store.load(a.id);
        const out = abs(a.output);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, render(t, a.format, a.language, a.full));
        return text(`Yazıldı: ${out}`);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
