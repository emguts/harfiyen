// Harfiyen as an MCP server over stdio. Audio and video stay on this computer, as in the web app.

import { copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Word } from "../../src/engine";
import type { MtLang } from "../../src/engine/languages";
import { alignText, placeByLines } from "../../src/lib/align";
import { buildCues, importedCues, SUBTITLE_RULES } from "../../src/lib/cues";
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
  wordsThrough,
} from "../../src/lib/cuts";
import { censorWords, clearBleeps, toggleWordsBleep, type Censor } from "../../src/lib/bleep";
import { replaceRange } from "../../src/lib/edit";
import { toJson, toSrt, toText, toVtt } from "../../src/lib/exporters";
import { findMatches, replaceMatches } from "../../src/lib/find";
import { clock } from "../../src/lib/format";
import { assign, labelWords, merge, rename } from "../../src/lib/speakers";
import { parseSubtitles } from "../../src/lib/subtitles";
import { retime, shiftAll, shiftSpan } from "../../src/lib/timing";
import { wordsIn } from "../../src/lib/trim";
import { writeNumbers } from "../../src/lib/numbers";
import { sourceKey } from "../../src/lib/translation";
import { renderCaptions, DEFAULT_CAPTIONS, type RenderOptions } from "./captions";
import { findChrome, missingChrome } from "./chrome";
import { renderChrome, type ChromeStyle } from "./chromeCaptions";
import * as jobs from "./jobs";
import { fontIdOf, lookOf, saveLookToApp } from "./appstyle";
import { dubBySentence, dubKey, dubLines, dubWavPath, loadDub, placeLines, removeDub, saveDub, speak, timeToDub, wordsFromText, writeDubWav, type DubMeta } from "./dub";
import { BUNDLED } from "./fonts";
import { download, plan } from "./download";
import { gpuExecutionProvider } from "./engines";
import { installed, isReady, SPEECH_MODELS, UNIT_IDS, UNITS } from "./models";
import { fitVoice, speaker, VOICE_INFO, type Voice, type VoiceLang, type VoiceModel } from "./voices";
import { alignAudioSpans, METHODS, planCuts, punctuate, tellSpeakers, transcribe, translate, waveformOf, type WhisperId } from "./pipeline";
import { isMtLang, LANG_CHOICES, langName, MT_LANGS, SPEECH_CODES, transcriptLang } from "./lang";
import { PROJECT_EXT, readProject, writeProject } from "./project";
import { detectCrop, ffmpegOk, probe } from "./audio";
import * as store from "./transcript";
import type { Transcript } from "./transcript";

// stdout carries the protocol: anything printed there would corrupt it.
console.log = console.error;

/** photo_frame as the app keeps it: "off" (or nothing asked and none in the project) is no frame. */
const frameOf = (asked: string | undefined, project: string | undefined) =>
  ((asked ?? project) === "off" ? undefined : (asked ?? project)) as "tint" | "solid" | "blur" | undefined;

// The package's own version: package.json sits one level up from both src/server.ts and dist/server.js.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
/** Sent once at the start: the usual order of the tools, so the model does not find it out by trial. */
const INSTRUCTIONS = [
  "Harfiyen: konuşmayı yazıya döker, düzenler, çevirir, seslendirir ve altyazılı video yazar.",
  "Akış: status (eksik model varsa download_models, kullanıcı onayıyla) → transcribe / import_subtitles / import_project → transkript kimliğiyle çalış.",
  "Okuma: get_transcript lines en ucuzudur; [ilk..son] kelime sıraları edit_words, cut_words, bleep_words, retime_words ve set_range'e verilir. Bir şey aramak için find_text, tüm metni çekmekten ucuzdur.",
  "Kurgu: plan_jump_cut ya da cut_words, gerekirse set_range; seslendirme: translate → dub.",
  "Video: render_captions önce preview_at ile tek kare (saniyeler sürer), beğenilince tam video. Uzun işlerde background=true ve job_status.",
  "Her düzenleme undo ile geri alınır; history son düzenlemeleri listeler.",
].join("\n");

const server = new McpServer({ name: "harfiyen", version }, { instructions: INSTRUCTIONS });

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const abs = (p: string) => resolve(p.replace(/^~(?=[/\\]|$)/, homedir()));
const effectiveLang = (t: Transcript) => transcriptLang(t.lang, t.detectedLang);

type Extra = { _meta?: { progressToken?: string | number }; signal?: AbortSignal; sendNotification: (n: never) => Promise<void> };

/** Runs heavy work as a job: waits for it, sending progress to the client, or hands back the job id. */
async function heavy(tool: string, extra: Extra, background: boolean | undefined, work: (report: jobs.Report) => Promise<string>) {
  let last = 0;
  const token = extra._meta?.progressToken;
  const { job, done } = jobs.start(tool, work, (j) => {
    const now = Date.now();
    if (token === undefined || now - last < 1000) return;
    last = now;
    void extra
      .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: Math.round(j.progress * 100), total: 100, message: j.message } } as never)
      .catch(() => {});
  });
  if (background) return text(`İş başlatıldı: ${job.id}. İlerlemesi job_status ile sorulabilir, cancel_job ile durdurulabilir.`);
  const onAbort = () => jobs.cancel(job.id);
  extra.signal?.addEventListener("abort", onAbort, { once: true });
  const finished = await done.finally(() => extra.signal?.removeEventListener("abort", onAbort));
  if (finished.state === "cancelled") return fail(jobs.CANCELLED);
  return finished.state === "error" ? fail(finished.error) : text(finished.result ?? "");
}

const view = (t: Transcript, language: "transcript" | "translation" = "transcript"): Word[] => {
  if (language === "translation") {
    if (!t.translation) throw new Error("Bu transkriptin çevirisi yok; önce translate çalıştırılmalı.");
    return labelWords(t.translation.words, t.speakers);
  }
  return labelWords(t.words, t.speakers);
};

/** The translation was made from other words than the transcript has now (the app says the same). */
const stale = (t: Transcript) => !!t.translation && t.translation.source !== sourceKey(t.words);

const summary = (t: Transcript) => {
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

function render(t: Transcript, format: "lines" | "text" | "srt" | "vtt" | "json", language: "transcript" | "translation", full = false): string {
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
function compactJson(json: string): string {
  const { words, ...meta } = JSON.parse(json) as { words: { text: string; start: number; end: number; speaker?: string }[] };
  return JSON.stringify({ ...meta, words: words.map((w) => (w.speaker === undefined ? [w.text, w.start, w.end] : [w.text, w.start, w.end, w.speaker])) });
}

/** The first lines of a transcript after a tool changed it: enough to check the result; the rest is a get_transcript away. */
const PREVIEW_LINES = 15;
function preview(lines: string): string {
  const all = lines.split("\n");
  return all.length <= PREVIEW_LINES ? lines : `${all.slice(0, PREVIEW_LINES).join("\n")}\n… ${all.length - PREVIEW_LINES} satır daha (get_transcript)`;
}

const trimmed = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} karakter daha var; max_chars artırılabilir)` : s);

const Format = z.enum(["lines", "text", "srt", "vtt", "json"]);
const MT_CODES = MT_LANGS as unknown as [string, ...string[]];
const Language = z.enum(["transcript", "translation"]).default("transcript");
const Background = z.boolean().optional().describe("true: iş arka planda sürer, job_status ile sorulur");

server.registerTool(
  "status",
  {
    title: "Durum",
    description: "Hangi modellerin diskte olduğunu, indirilebilecek eksik modelleri (boyutlarıyla), ffmpeg'in kurulu olup olmadığını ve kayıtlı transkriptleri gösterir.",
    inputSchema: {},
  },
  async () => {
    const [ff, fp] = await Promise.all([
      ffmpegOk(),
      probe("/dev/null").then(() => true, (e: Error) => !/çalıştırılamadı/.test(e.message)),
    ]);
    const m = installed();
    return text(
      JSON.stringify(
        {
          ffmpeg: ff && fp,
          ffprobe: fp,
          chrome: findChrome(),
          gpu: gpuExecutionProvider(),
          ...m,
          voices: Object.fromEntries((Object.keys(VOICE_INFO) as VoiceModel[]).map((v) => [v, { ...VOICE_INFO[v], installed: isReady(`voice-${v}`) }])),
          fonts: BUNDLED.map((f) => f.family),
          transcripts: store.list().length,
        },
      ),
    );
  },
);

server.registerTool(
  "download_models",
  {
    title: "Modelleri indir",
    description:
      "Eksik modelleri model sunucusundan bu bilgisayara indirir (status eksik olanları boyutlarıyla listeler). İndirme yüzlerce MB olabilir; " +
      "KULLANICI KABUL ETMEDEN indirme. İstemci kullanıcıya soru sorabiliyorsa araç onayı kendisi sorar; sormuyorsa önce kullanıcıya sor, kabul ederse onay: true ile çağır. " +
      "onay verilmeden çağrılırsa yalnızca ne indirileceğini ve boyutunu söyler.",
    inputSchema: {
      models: z.array(z.enum(UNIT_IDS)).min(1).describe("İndirilecek modeller: " + Object.values(UNITS).map((u) => `${u.id} (${u.name}, ~${u.mb} MB)`).join("; ")),
      onay: z.boolean().optional().describe("Kullanıcı bu indirmeyi açıkça kabul ettiyse true"),
      background: Background,
    },
  },
  async (a, extra) => {
    try {
      const p = await plan(a.models);
      if (!p.units.length) return text("İstenen modellerin hepsi zaten kurulu.");
      const mb = Math.ceil(p.bytes / 1e6);
      const list = p.units.map((u) => `- ${u.name} (~${u.mb} MB)`).join("\n");
      const summary = `${list}\nToplam yaklaşık ${mb} MB, şuraya indirilir: ${p.root}`;
      let agreed = false;
      if (server.server.getClientCapabilities()?.elicitation) {
        // The client asks the user itself, so the answer does not pass through the model.
        try {
          const r = await server.server.elicitInput({
            message: `Şu modeller indirilsin mi?\n${summary}`,
            requestedSchema: { type: "object", properties: { onay: { type: "boolean", title: "İndir", description: `${mb} MB indirilecek` } }, required: ["onay"] },
          });
          if (r.action !== "accept" || r.content?.onay !== true) return text("Kullanıcı indirmeyi kabul etmedi; hiçbir şey indirilmedi.");
          agreed = true;
        } catch {
          // The client could not show the question; fall back to asking through the conversation.
        }
      }
      if (!agreed && a.onay !== true) {
        return text(`İndirme için kullanıcının onayı gerekiyor:\n${summary}\nKullanıcıya sor; kabul ederse bu aracı aynı modellerle onay: true vererek yeniden çağır. Hiçbir şey indirilmedi.`);
      }
      return await heavy("download_models", extra, a.background, async (report) => {
        await download(p, report);
        return `İndirildi:\n${list}`;
      });
    } catch (e) {
      return fail(e);
    }
  },
);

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
      name: z.string().optional(),
      background: Background,
    },
  },
  (a, extra) =>
    heavy("transcribe", extra as unknown as Extra, a.background, async (report) => {
      const file = abs(a.file);
      const music = a.music || a.vocals;
      const vocals = a.vocals;
      const { words, duration, detectedLang } = await transcribe({ ...a, file, music, vocals }, report);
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
      });
      const lines = render(t, "lines", "transcript");
      return `${summary(t)}\n\n${preview(lines)}`;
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

const CutRangeSchema = z.object({
  first: z.number().int().min(0).optional().describe("Kelime sırası (0'dan)"),
  last: z.number().int().min(0).optional().describe("Dahil"),
  count: z.number().int().min(1).optional().describe("last yerine"),
  start: z.number().min(0).optional().describe("Saniye (sıra yerine)"),
  end: z.number().min(0).optional(),
});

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

      const picked = new Set<number>();
      for (const r of a.ranges ?? []) {
        if (r.first !== undefined) {
          const last = r.last ?? (r.count !== undefined ? r.first + r.count - 1 : r.first);
          if (r.first >= t.words.length || last >= t.words.length || last < r.first) {
            throw new Error(`Kelime aralığı ${r.first}..${last} geçersiz (0..${t.words.length - 1}).`);
          }
          for (let i = r.first; i <= last; i++) picked.add(i);
        } else if (r.start !== undefined && r.end !== undefined && r.end > r.start) {
          t.words.forEach((w, i) => {
            if (w.end > r.start! && w.start < r.end!) picked.add(i);
          });
        } else {
          throw new Error("Her aralıkta (first, last/count) ya da (start, end) verilmeli.");
        }
      }

      store.checkpoint(t, `cut_words (${a.mode})`);
      let next = t.words.slice();

      if (a.mode === "keep_only") {
        if (!picked.size) throw new Error("keep_only için en az bir kelime aralığı (ranges) seçilmeli.");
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
      return text(
        `${summary(t)}\nTutulan parçalar (${parts.length} parça, çıktı süresi ${outLen.toFixed(1)} sn): ${partsText}`,
      );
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
      const picked = new Set<number>();
      for (const r of a.ranges ?? []) {
        if (r.first !== undefined) {
          const last = r.last ?? (r.count !== undefined ? r.first + r.count - 1 : r.first);
          if (r.first >= t.words.length || last >= t.words.length || last < r.first) {
            throw new Error(`Kelime aralığı ${r.first}..${last} geçersiz (0..${t.words.length - 1}).`);
          }
          for (let i = r.first; i <= last; i++) picked.add(i);
        } else if (r.start !== undefined && r.end !== undefined && r.end > r.start) {
          t.words.forEach((w, i) => {
            if (w.end > r.start! && w.start < r.end!) picked.add(i);
          });
        } else {
          throw new Error("Her aralıkta (first, last/count) ya da (start, end) verilmeli.");
        }
      }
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
        if (a.as_translation) {
          store.checkpoint(t, `align_text (çeviri ${a.as_translation})`);
          t.translation = { lang: a.as_translation as MtLang, source: sourceKey(t.words), words: placed };
          store.save(t);
          return text(`Çeviri yerleştirildi (${a.as_translation}, ${placed.length} kelime).\n${summary(t)}`);
        }
        const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: placed, speakers: undefined, translation: undefined });
        return text(`${summary(out)}\n${placed.length} kelime mevcut satırların zamanlarına bire bir yerleştirildi.`);
      }
      const keepLines = a.lines ?? false;
      if (!a.refine) {
        const t = store.load(a.id);
        const timed = alignText(t.words, a.text, { lines: keepLines });
        const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: timed.words, speakers: undefined, translation: undefined });
        return text(`${summary(out)}\n${timed.anchored.filter(Boolean).length}/${timed.words.length} kelime dökümle eşleşti.${unmatchedReport(timed.words, timed.anchored)}`);
      }
      return await heavy("align_text", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        const timed = alignText(t.words, a.text, { lines: keepLines });
        const refined = await alignAudioSpans(t, timed, { model: a.model as WhisperId | undefined, vocals: a.vocals }, report);
        const out = store.create({ ...t, name: `${t.name} (hizalı)`, words: refined, speakers: undefined, translation: undefined });
        return `${summary(out)}\n${timed.anchored.filter(Boolean).length}/${timed.words.length} kelime dökümle eşleşti; sesle ince ayar uygulandı.${unmatchedReport(refined, timed.anchored)}`;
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
  "tell_speakers",
  {
    title: "Konuşmacıları ayır",
    description: "Kimin ne zaman konuştuğunu sesinden bulur. Konuşmacılar \"Konuşmacı 1\", \"Konuşmacı 2\" diye adlanır; rename_speaker ile değişir.",
    inputSchema: { id: z.string(), speakers: z.number().int().min(1).max(12).optional().describe("Kaç kişi konuşuyor; biliniyorsa sonucu iyileştirir"), background: Background },
  },
  (a, extra) =>
    heavy("tell_speakers", extra as unknown as Extra, a.background, async (report) => {
      const t = store.load(a.id);
      store.checkpoint(t, "tell_speakers");
      t.speakers = await tellSpeakers(t, a.speakers, report);
      store.save(t);
      return `${t.speakers.names.length} konuşmacı bulundu.\n${preview(render(t, "lines", "transcript"))}`;
    }),
);

server.registerTool(
  "rename_speaker",
  {
    title: "Konuşmacıyı adlandır",
    description: "Konuşmacıya ad verir (SRT, VTT, metin ve videoda bu ad görünür).",
    inputSchema: { id: z.string(), speaker: z.number().int().min(0).describe("Konuşmacının sırası, 0'dan başlar"), name: z.string().min(1) },
  },
  async (a) => {
    try {
      const t = store.load(a.id);
      if (!t.speakers) throw new Error("Önce tell_speakers çalıştırılmalı.");
      if (a.speaker >= t.speakers.names.length) throw new Error(`Konuşmacı ${a.speaker} yok (0..${t.speakers.names.length - 1}).`);
      store.checkpoint(t, `rename_speaker ${a.speaker}`);
      t.speakers = rename(t.speakers, a.speaker, a.name);
      store.save(t);
      return text(`Konuşmacılar: ${t.speakers.names.join(", ")}`);
    } catch (e) {
      return fail(e);
    }
  },
);

const JumpCutShape = {
  gap: z.number().min(0.1).default(0.6).describe("Kesilecek en kısa sessizlik, saniye"),
  pad: z.number().min(0).default(0.15).describe("Konuşmanın iki yanında kalan sessizlik, saniye"),
  fillers: z.boolean().default(true).describe("\"ııı\", \"eee\", \"hmm\" gibi dolgu sesleri de kes"),
};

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

/** The app's preset each ffmpeg style stands for. */
const STYLE_PRESET: Record<string, string> = {
  klasik: "klasik",
  sade: "sade",
  karaoke: "karaoke",
  akis: "akis",
  odak: "odak",
  vurgu: "vurgu",
  pop: "pop",
  netles: "netles",
  "tek-kelime": "tek",
};

/** The jump cut's settings for render_captions: left out, the project's (or the defaults) apply. */
const JumpCutOptional = {
  gap: z.number().min(0.1).optional().describe("Kesilecek en kısa sessizlik, saniye (varsayılan 0,6)"),
  pad: z.number().min(0).optional().describe("Konuşmanın iki yanında kalan sessizlik, saniye (varsayılan 0,15)"),
  fillers: z.boolean().optional().describe("\"ııı\", \"eee\", \"hmm\" gibi dolgu sesleri de kes (varsayılan açık)"),
};

server.registerTool(
  "render_captions",
  {
    title: "Altyazılı video",
    description:
      "Altyazıyı videoya yazar; cut_words/jump_cut kesimleri tek geçişte uygulanır. import_project'ten gelen transkriptte projenin stili ve kadrajı varsayılandır (verilenler üstüne yazar; use_project=false yok sayar). " +
      "Stiller: klasik kutu, sade gölge, karaoke dolan kelime, akis beliren, odak/netles bulanıktan netleşen, vurgu işaretleyici, pop 3 iri kelime, tek-kelime. " +
      "Varsayılan çizim kurulu Chrome'da uygulamanın kendi kodudur; Chrome yoksa ffmpeg. Yalnız Chrome'da: preset, glass, kinetic*, picture aura/blur, aura*, photo*, cover*, logo*, weight, censor blur/bar. " +
      "Önce preview_at ile tek kare bakmak ucuzdur.",
    inputSchema: {
      id: z.string(),
      output: z.string().describe(".mp4 yolu"),
      use_project: z.boolean().default(true),
      style: z.enum(["klasik", "sade", "karaoke", "akis", "odak", "vurgu", "pop", "netles", "tek-kelime"]).optional(),
      engine: z.enum(["auto", "ffmpeg", "chrome"]).default("auto"),
      preset: z.enum(["klasik", "karaoke", "dolgu", "akis", "odak", "vurgu", "pop", "tek", "netles", "sade", "cam"]).optional().describe("Uygulamanın stili; cam yalnız burada"),
      hidden: z.boolean().optional().describe("Yazı çizme (yalnız ses/aura/logo/kesim için)"),
      kinetic: z.enum(["dugum", "pano", "fizik", "kamera", "poster", "darbe", "maske", "tunel"]).optional().describe("Altyazı yerine tam ekran kinetik tipografi"),
      kinetic_palette: z.enum(["gece", "neon", "krem", "mercan", "firuze"]).optional(),
      kinetic_backdrop: z.enum(["stage", "aura"]).optional().describe("Görüntü yokken kinetik zemin"),
      picture: z.enum(["video", "blur", "aura"]).optional().describe("blur: bulanık koyu görüntü; aura: görüntü yerine sesle hareket eden aura"),
      aura: z.enum(["cini", "gunbatimi", "orman", "lavanta", "gece"]).optional().describe("Aura paleti"),
      aura_style: z.enum(["aura", "halo", "spektrum", "kure", "akis"]).optional(),
      photo_file: z.string().optional().describe("Aura yerine arka plan resmi ya da döngüsel sessiz video"),
      photo_blur: z.boolean().optional(),
      photo_frame: z
        .enum(["off", "tint", "solid", "blur"])
        .optional()
        .describe("Resmin tamamı üstte, altyazı altındaki zeminde (yalnız resim): tint görselin koyu rengi, solid photo_frame_color, blur bulanık resim"),
      photo_frame_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("photo_frame solid için zemin (#000000)"),
      cover_file: z.string().optional().describe("Ortada albüm kapağı görseli"),
      cover_size: z.number().min(0.15).max(0.75).optional().describe("Kısa kenarın payı (0,44)"),
      logo_file: z.string().optional(),
      logo_corner: z.enum(["tl", "tr", "bl", "br"]).optional().describe("Varsayılan tr"),
      logo_size: z.number().min(0.05).max(0.35).optional().describe("Kısa kenarın payı (0,14)"),
      logo_opacity: z.number().min(0.1).max(1).optional(),
      emphasis: z.boolean().optional().describe("Yüksek sesle söylenen kelimeyi büyüt"),
      language: z.enum(["transcript", "translation", "both"]).default("transcript").describe("both: çift dilli"),
      dub: z.boolean().optional().describe("Seslendirmeyi karıştır (varsayılan: varsa)"),
      original_volume: z.number().min(0).max(0.5).default(0).describe("Seslendirme altında orijinal ses"),
      follow_dub: z.boolean().optional().describe("Altyazı seslendirmenin zamanını izlesin (varsayılan açık)"),
      font: z.string().optional().describe(`Paketli (${BUNDLED.map((f) => f.family).join(", ")}) ya da sistem yazı tipi`),
      font_file: z.string().optional().describe("TTF/OTF (Chrome'da WOFF/WOFF2 de)"),
      bold: z.boolean().optional().describe("Yalnız ffmpeg; Chrome'da weight"),
      weight: z.number().int().min(100).max(900).optional().describe("Yalnız değişken yazı tiplerinde"),
      italic: z.boolean().optional(),
      tracking: z.number().min(-0.1).max(0.5).optional().describe("Harf aralığı, em"),
      uppercase: z.boolean().optional().describe("Türkçe kurala göre (i → İ)"),
      size: z.number().min(0.02).max(0.15).optional().describe("Yazı boyu, kare payı (Chrome'da kısa kenarın)"),
      position: z.enum(["alt", "orta", "ust"]).optional(),
      text_background: z.enum(["box", "outline", "shadow", "glass"]).optional(),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Vurgu rengi"),
      speaker_names: z.boolean().optional().describe("Konuşan değişince adını yaz"),
      censor: z.enum(["stars", "blur", "bar", "hide", "off"]).optional().describe("bleep_words kelimeleri altyazıda (varsayılan stars)"),
      aspect: z.enum(["9:16", "4:5", "1:1", "16:9"]).optional().describe("Verilirse projenin kırpma kutusu yok sayılır"),
      auto_crop: z.boolean().default(false).describe("Siyah kenarları otomatik kırp"),
      crop_position: z.enum(["orta", "sol", "sag", "ust", "alt"]).optional(),
      fit: z.enum(["fill", "fit"]).optional().describe("fill: kapla ve kes; fit: tamamı görünsün"),
      backdrop: z.enum(["black", "blur"]).optional().describe("fit'te boşluğun zemini"),
      preview_at: z.number().min(0).optional().describe("Video yerine bu saniyedeki tek kareyi yaz (hızlı ön izleme)"),
      jump_cut: z.boolean().optional().describe("Sessizlik ve dolgu seslerini kes (varsayılan: projenin)"),
      ...JumpCutOptional,
      save_to_project: z.boolean().default(true).describe("Ayarları transkripte kaydet"),
      codec: z.enum(["h264", "hevc"]).default("h264"),
      crf: z.number().int().min(10).max(35).default(20).describe("Kalite; düşük daha iyi"),
      width: z.number().int().min(240).max(3840).optional().describe("Çıkış genişliği, piksel"),
      background: Background,
    },
  },
  (a, extra) =>
    heavy("render_captions", extra as unknown as Extra, a.background, async (report) => {
      const t = store.load(a.id);
      const look = a.use_project ? lookOf(t.app) : lookOf(undefined);
      // The project's size, position and background belong to its own style: with another style asked for, they are left out.
      const ownStyle = a.style === undefined || a.style === look.style;
      const fromProject = ownStyle ? look.captions : { ...look.captions, size: undefined, sizeBasis: undefined, position: undefined, background: undefined };
      const size =
        a.size !== undefined
          ? { size: a.size }
          : fromProject.size !== undefined
            ? { size: fromProject.size, sizeBasis: fromProject.sizeBasis }
            : { size: DEFAULT_CAPTIONS.size };
      // A ratio or position asked for here replaces the project's crop; a fit asked for drops the crop box (a box is a fill).
      const ownCrop = a.aspect === undefined && a.crop_position === undefined;
      const fit = a.fit ?? (ownCrop ? look.fit : undefined) ?? "fill";
      const jumpCut =
        a.jump_cut === false
          ? undefined
          : a.jump_cut === true || look.jumpCut
            ? { gap: a.gap ?? look.jumpCut?.gap, pad: a.pad ?? look.jumpCut?.pad, fillers: a.fillers ?? look.jumpCut?.fillers }
            : undefined;
      // Asking for a caption or kinetic style turns captions back on when the project had them hidden.
      const hidden = a.hidden ?? (a.style !== undefined || a.preset !== undefined || a.kinetic !== undefined ? false : look.hidden);
      const opts: RenderOptions = {
        output: abs(a.output),
        captions: {
          style: a.style ?? look.style ?? DEFAULT_CAPTIONS.style,
          font: a.font ?? look.captions.font ?? DEFAULT_CAPTIONS.font,
          bold: a.bold,
          italic: a.italic ?? look.captions.italic,
          tracking: a.tracking ?? look.captions.tracking,
          uppercase: a.uppercase ?? look.captions.uppercase,
          ...size,
          position: a.position ?? fromProject.position,
          background: a.text_background === "glass" ? "box" : (a.text_background ?? fromProject.background),
          color: a.color ?? look.captions.color ?? DEFAULT_CAPTIONS.color,
          accent: a.accent ?? look.captions.accent ?? DEFAULT_CAPTIONS.accent,
        },
        hidden,
        emphasis: a.emphasis ?? look.emphasis ?? false,
        speakerNames: a.speaker_names ?? look.speakerNames,
        censor: a.censor ?? look.censor,
        fontFile: a.font_file ? abs(a.font_file) : undefined,
        aspect: a.aspect ?? look.aspect,
        cropPosition: a.crop_position,
        fit,
        backdrop: a.backdrop ?? (ownCrop ? look.backdrop : undefined),
        cropBox: ownCrop && fit === "fill" ? look.cropBox : undefined,
        jumpCut,
        language: a.language,
        lang: a.language === "translation" || a.language === "both" ? t.translation?.lang : effectiveLang(t),
        previewAt: a.preview_at,
        dub: a.dub,
        original: a.original_volume,
        followDub: a.follow_dub,
        codec: a.codec,
        crf: a.crf,
        width: a.width,
      };

      const early: string[] = [];
      if (a.auto_crop && t.source && a.picture !== "aura" && !a.photo_file && !a.cover_file) {
        const info = await probe(t.source).catch(() => null);
        if (info?.hasVideo) {
          const detected = await detectCrop(t.source, info.duration, info.width, info.height);
          if (detected) {
            opts.cropBox = detected;
            opts.fit = "fill";
            early.push(`Siyah kenarlar otomatik kırpıldı (${Math.round(detected.w * info.width)}x${Math.round(detected.h * info.height)}).`);
          } else {
            early.push("Otomatik kırpma: belirgin siyah kenar bulunamadı.");
          }
        }
      }

      // The app's own renderer (Chrome) draws every look as the app does; ffmpeg is the stand-in when there is no Chrome.
      const asked = [
        a.preset,
        a.text_background === "glass" || undefined,
        a.kinetic,
        a.kinetic_palette,
        a.kinetic_backdrop,
        a.picture === "aura" || a.picture === "blur" || undefined,
        a.aura,
        a.aura_style,
        a.photo_file,
        a.photo_blur,
        a.photo_frame,
        a.photo_frame_color,
        a.cover_file,
        a.cover_size,
        a.logo_file,
        a.logo_corner,
        a.logo_size,
        a.logo_opacity,
      ].some((x) => x !== undefined);
      const chrome = a.engine === "ffmpeg" ? null : findChrome();
      if (!chrome && (a.engine === "chrome" || asked)) throw new Error(missingChrome());
      const standIn = !chrome && a.engine === "auto" ? "Chrome bulunamadı; altyazı ffmpeg ile yazıldı, uygulamadakinden farklı çizilebilir (konuşmacı adı gibi). Chrome kurulursa uygulamanın kendi çizimi kullanılır." : "";

      if (standIn) early.unshift(standIn);
      if (!a.cover_file && a.cover_size !== undefined) {
        early.push("cover_size için cover_file da verilmeli.");
      }
      if (look.missingFont && !a.font_file && !a.font && !hidden) {
        early.push("Projede kendi yüklediğin bir yazı tipi var; dosyası projede olmadığı için varsayılan yazı tipi kullanıldı (font_file ile verilebilir).");
      }
      if (look.logo?.on && !a.logo_file) {
        early.push("Projede logo açık; dosyası projede olmadığı için kullanılmadı (logo_file ile verilebilir).");
      }
      if (look.photo && !a.photo_file && a.picture === undefined) {
        early.push("Projede arka plan fotoğrafı var; dosyası projede olmadığı için kullanılmadı (photo_file ile verilebilir).");
      }
      if (!a.logo_file && (a.logo_corner !== undefined || a.logo_size !== undefined || a.logo_opacity !== undefined)) {
        early.push("logo_corner, logo_size ve logo_opacity için logo_file da verilmeli.");
      }
      if (!a.photo_file && a.photo_blur !== undefined) {
        early.push("photo_blur için photo_file da verilmeli.");
      }
      if (!a.photo_file && (a.photo_frame !== undefined || a.photo_frame_color !== undefined)) {
        early.push("photo_frame ve photo_frame_color için photo_file da verilmeli.");
      }
      if (!chrome && a.weight !== undefined) early.push("weight yalnızca Chrome yolunda var; ffmpeg yolunda yalnızca bold açık ya da kapalıdır.");
      const family = a.font_file ? undefined : (a.font ?? undefined);
      const fontId = family ? fontIdOf(family) : undefined;
      const preset = a.preset ?? (a.style ? STYLE_PRESET[a.style] : look.settings ? undefined : "sade");
      const projectKinetic = !preset && !hidden && (look.settings as { kinetic?: { on?: boolean } } | undefined)?.kinetic?.on === true;
      // A palette or backdrop alone changes the project's kinetic stage; it does not turn one on.
      const kineticPatch = { ...(a.kinetic_palette && { palette: a.kinetic_palette }), ...(a.kinetic_backdrop && { backdrop: a.kinetic_backdrop }) };
      const kinetic = a.kinetic ? { style: a.kinetic, ...kineticPatch } : projectKinetic && Object.keys(kineticPatch).length ? kineticPatch : undefined;
      const stylePatch = {
        ...(fontId && { font: fontId }),
        ...(a.size !== undefined && { size: a.size }),
        ...(a.position && { position: { alt: "bottom", orta: "middle", ust: "top" }[a.position] }),
        ...(a.color && { textColor: a.color }),
        ...(a.accent && { accentColor: a.accent }),
        ...(a.weight !== undefined && { weight: a.weight }),
        ...(a.italic !== undefined && { italic: a.italic }),
        ...(a.tracking !== undefined && { tracking: a.tracking }),
        ...(a.uppercase !== undefined && { uppercase: a.uppercase }),
        ...(a.text_background && { background: a.text_background }),
        ...(a.speaker_names !== undefined && { speakerNames: a.speaker_names }),
        ...(a.censor !== undefined && { censor: a.censor }),
        ...(a.aura && { aura: a.aura }),
        ...(a.aura_style && { auraStyle: a.aura_style }),
      };

      if (a.save_to_project && a.preview_at === undefined) {
        const mediaInfo = t.source ? await probe(t.source).catch(() => null) : null;
        t.app = saveLookToApp(a.use_project ? t.app : undefined, {
          preset,
          patch: stylePatch,
          kinetic,
          picture: a.picture,
          hidden,
          emphasis: a.emphasis,
          speakerNames: a.speaker_names,
          logo: a.logo_file
            ? {
                corner: a.logo_corner ?? look.logo?.corner ?? "tr",
                size: a.logo_size ?? look.logo?.size ?? 0.14,
                opacity: a.logo_opacity ?? look.logo?.opacity ?? 1,
              }
            : undefined,
          photo: a.photo_file ? { blur: a.photo_blur ?? look.photoBlur, frame: frameOf(a.photo_frame, look.photoFrame), frameColor: a.photo_frame_color ?? look.photoFrameColor } : undefined,
          aspect: opts.aspect,
          fit: a.fit,
          backdrop: a.backdrop,
          cropPosition: a.crop_position,
          mediaSize: mediaInfo && mediaInfo.hasVideo ? { width: mediaInfo.width, height: mediaInfo.height } : undefined,
          jumpCut: a.jump_cut,
          jumpCutOpts: jumpCut,
        });
        store.save(t);
      }

      let r: { output: string; seconds: number; cuts: number; size: string; dubbed: boolean; notes: string[] };
      let drawnBy = "";
      if (chrome) {
        if (!kinetic && Object.keys(kineticPatch).length) {
          early.push("kinetic_palette ve kinetic_backdrop yalnızca kinetik tipografi açıkken (kinetic parametresi ya da projede) kullanılır.");
        }
        const c: ChromeStyle = {
          settings: a.use_project ? look.settings : undefined,
          // No style asked for and no project: sade, the look this tool has always started from.
          preset,
          patch: stylePatch,
          kinetic,
          picture: a.picture,
          fontFile: a.font_file ? abs(a.font_file) : undefined,
          logo: a.logo_file
            ? {
                file: abs(a.logo_file),
                corner: a.logo_corner ?? look.logo?.corner ?? "tr",
                size: a.logo_size ?? look.logo?.size ?? 0.14,
                opacity: a.logo_opacity ?? look.logo?.opacity ?? 1,
              }
            : undefined,
          photo: a.photo_file ? { file: abs(a.photo_file), ...{ blur: a.photo_blur ?? look.photoBlur, frame: frameOf(a.photo_frame, look.photoFrame), frameColor: a.photo_frame_color ?? look.photoFrameColor } } : undefined,
          cover: a.cover_file ? { file: abs(a.cover_file), size: a.cover_size ?? 0.44 } : undefined,
        };
        if (a.bold !== undefined) early.push("bold Chrome yolunda yok; kalınlık için weight (100–900) kullanılır.");
        const done = await renderChrome(t, opts, c, report);
        r = done;
        drawnBy = `\nUygulamanın kendi çizimiyle yazıldı (Chrome, ${done.gpu}).`;
        if (family && !fontId) r.notes.push(`"${family}" paketli yazı tiplerinden değil; Chrome yolunda yalnızca paketli olanlar kullanılır, projenin yazı tipi kalır.`);
      } else {
        r = await renderCaptions(t, opts, report);
      }
      const given = [
        a.style === undefined && a.hidden === undefined && !chrome && look.used.style,
        ownCrop && a.fit === undefined && look.used.crop,
        a.jump_cut === undefined && look.used.jumpCut,
      ].filter(Boolean);
      const used = given.length ? `\nProjeden: ${given.join(", ")}` : "";
      // What only the app's renderer draws is told about only when ffmpeg stood in for it.
      const notes = [...early, ...(chrome ? [] : look.chromeOnly.map((x) => x.note)), ...look.notes].map((n) => `\nNot: ${n}`).join("");
      const dubbed = a.preview_at === undefined && r.dubbed ? `\nSeslendirme karıştırıldı (orijinal ses %${Math.round(a.original_volume * 100)}).` : "";
      const more = r.notes.map((n) => `\nNot: ${n}`).join("");
      const head =
        a.preview_at !== undefined
          ? `Ön izleme karesi yazıldı: ${r.output}\n${r.size}, t=${a.preview_at} sn`
          : `Yazıldı: ${r.output}\n${r.size}, ${r.seconds.toFixed(1)} sn${r.cuts ? `, ${r.cuts} kesim` : ""}`;
      return `${head}${drawnBy}${used}${dubbed}${notes}${more}`;
    }),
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
  "assign_speaker",
  {
    title: "Konuşmacı ata",
    description:
      "Bir satırı ya da zaman aralığını bir konuşmacıya verir (kelime aralığı first+count ya da start+end saniye). speaker mevcut bir konuşmacının sırasıdır; yeni bir kişi için konuşmacı sayısına eşit bir sıra verilir (name ile adlanır). tell_speakers'ın yanlış böldüğü yeri düzeltir; konuşmacı hiç ayrılmamışsa elle de başlanabilir.",
    inputSchema: {
      id: z.string(),
      speaker: z.number().int().min(0),
      first: z.number().int().min(0).optional(),
      count: z.number().int().min(1).default(1),
      start: z.number().min(0).optional(),
      end: z.number().min(0).optional(),
      name: z.string().optional().describe("Yeni konuşmacının adı"),
    },
  },
  async (a) => {
    try {
      const t = store.load(a.id);
      let start = a.start;
      let end = a.end;
      if (a.first !== undefined) {
        if (a.first + a.count > t.words.length) throw new Error(`Aralık ${a.first}..${a.first + a.count - 1} dışarıda (0..${t.words.length - 1}).`);
        start = t.words[a.first].start;
        end = t.words[a.first + a.count - 1].end;
      }
      if (start === undefined || end === undefined || end <= start) throw new Error("Bir kelime aralığı (first, count) ya da zaman aralığı (start, end) verilmeli.");
      const sp = t.speakers ?? { names: [], turns: [] };
      if (a.speaker > sp.names.length) throw new Error(`Konuşmacı ${a.speaker} yok; yeni kişi için ${sp.names.length} verilmeli (0..${sp.names.length - 1} mevcut).`);
      store.checkpoint(t, `assign_speaker ${a.speaker} ${start.toFixed(1)}–${end.toFixed(1)}`);
      let next = assign(sp, start, end, a.speaker);
      // Unused speakers are dropped and the rest renumbered, so the new one is found by the turn it was given.
      const given = next.turns.find((x) => x.start <= start! + 1e-6 && x.end >= end! - 1e-6)?.speaker;
      if (a.name && given !== undefined) next = rename(next, given, a.name);
      t.speakers = next;
      store.save(t);
      return text(`Konuşmacılar: ${next.names.join(", ")}`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "merge_speakers",
  {
    title: "Konuşmacıları birleştir",
    description: "Aynı kişi iki kez çıktıysa birini ötekine katar: from'un bütün konuşmaları into'nun olur, from silinir ve sonrakiler yeniden numaralanır.",
    inputSchema: { id: z.string(), from: z.number().int().min(0), into: z.number().int().min(0) },
  },
  async (a) => {
    try {
      const t = store.load(a.id);
      if (!t.speakers) throw new Error("Önce tell_speakers çalıştırılmalı.");
      const n = t.speakers.names.length;
      if (a.from >= n || a.into >= n || a.from === a.into) throw new Error(`Geçersiz konuşmacılar: 0..${n - 1} arasında, birbirinden farklı iki sıra verilmeli.`);
      store.checkpoint(t, `merge_speakers ${a.from} → ${a.into}`);
      t.speakers = merge(t.speakers, a.from, a.into);
      store.save(t);
      return text(`Konuşmacılar: ${t.speakers.names.join(", ")}`);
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

const VoiceShape = {
  voice: z.enum(["ema", "mini", "ahenk", "supertonic"]).default("ema").describe("ahenk rakamları en iyi okur; supertonic çok dilli"),
  style: z.enum(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"]).default("M3").describe("Yalnız Supertonic: M erkek, F kadın"),
  pitch: z.number().min(-4).max(4).default(0).describe("Yarım ton; Supertonic'te yok"),
  seed: z.number().int().min(0).default(0).describe("Farklı vurgu"),
};

const SpeakerVoices = z
  .array(
    z.object({
      speaker: z.string().describe("Ad ya da numara (1'den)"),
      voice: z.enum(["ema", "mini", "ahenk", "supertonic"]).optional(),
      style: z.enum(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"]).optional(),
      pitch: z.number().min(-4).max(4).optional(),
      seed: z.number().int().min(0).optional(),
    }),
  )
  .optional()
  .describe("Konuşmacı başına ses (tell_speakers'tan sonra); eksik alanlar genel ses ayarından");

const voiceLabel = (v: Voice) => `${VOICE_INFO[v.model].name}${v.model === "supertonic" ? ` ${v.style}` : ""}`;

/** Each listed speaker's voice, by the speaker's number: the base voice with what was given on top. */
function speakerVoicesOf(
  asked: z.infer<typeof SpeakerVoices>,
  t: Transcript,
  base: Voice,
  lang: VoiceLang,
): Map<number, { name: string; voice: Voice }> {
  const out = new Map<number, { name: string; voice: Voice }>();
  if (!asked?.length) return out;
  const names = t.speakers?.names;
  if (!names?.length) throw new Error("Konuşmacı başına ses için önce tell_speakers ile konuşmacılar ayrılmalı.");
  for (const x of asked) {
    const wanted = x.speaker.trim();
    const byName = names.findIndex((n) => n.toLowerCase() === wanted.toLowerCase());
    const index = byName >= 0 ? byName : /^\d+$/.test(wanted) ? Number(wanted) - 1 : -1;
    if (index < 0 || index >= names.length) throw new Error(`"${x.speaker}" diye bir konuşmacı yok; olanlar: ${names.map((n, i) => `${i + 1}. ${n}`).join(", ")}.`);
    const given = { ...(x.voice && { model: x.voice }), ...(x.style && { style: x.style }), ...(x.pitch !== undefined && { pitch: x.pitch }), ...(x.seed !== undefined && { seed: x.seed }) };
    out.set(index, { name: names[index], voice: fitVoice({ ...base, ...given, lang }) });
  }
  return out;
}

/** The voice a tool asked for, moved to Supertonic where the language needs it. */
const SAMPLE: Record<VoiceLang, string> = {
  tr: "Merhaba, seslendirme bu sesle yapılacak.",
  en: "Hello, the dub will be read in this voice.",
  de: "Hallo, die Synchronisation wird mit dieser Stimme gesprochen.",
  fr: "Bonjour, le doublage sera lu avec cette voix.",
  es: "Hola, el doblaje se leerá con esta voz.",
  ru: "Здравствуйте, дубляж будет озвучен этим голосом.",
};

function voiceOf(a: { voice: VoiceModel; style: string; pitch: number; seed: number }, lang: string) {
  if (!isMtLang(lang)) throw new Error(`Seslendirme ${langName(lang)} için yok; okunabilen diller: tr, en, de, fr, es, ru.`);
  const asked: Voice = { lang, model: a.voice, style: a.style, pitch: a.pitch, seed: a.seed };
  const voice = fitVoice(asked);
  const note = voice.model !== asked.model ? `\nNot: ${lang === "tr" ? "Bu sesi" : `${langName(lang)} dilini`} yalnızca Supertonic okur; ses Supertonic'e çevrildi.` : "";
  return { voice, note };
}

server.registerTool(
  "dub",
  {
    title: "Seslendir",
    description:
      "Transkripti ya da çevirisini yapay sesle okur, her satırı kendi zamanına koyar (sığmayan 1,35 kata kadar hızlanır). Kaydedilir: render_captions videoya karıştırır, export_dub WAV verir. Başka dilde voice-over için önce translate, sonra language=translation (Türkçe dışı her zaman Supertonic).",
    inputSchema: { id: z.string(), language: Language, ...VoiceShape, speaker_voices: SpeakerVoices, background: Background },
  },
  (a, extra) =>
    heavy("dub", extra as unknown as Extra, a.background, async (report) => {
      const t = store.load(a.id);
      const tr = a.language === "translation";
      if (tr && !t.translation) throw new Error("Bu transkriptin çevirisi yok; önce translate çalıştırılmalı.");
      const words = tr ? t.translation!.words : t.words;
      const baseLang = effectiveLang(t);
      const lang = tr ? t.translation!.lang : baseLang;
      if (!words.length) throw new Error("Okunacak metin yok.");
      const { voice, note } = voiceOf(a, lang);
      const allLines = dubLines(words, dubBySentence(lang, baseLang));
      const lines = t.range ? allLines.filter((l) => l.end > t.range!.start && l.start < t.range!.end) : allLines;
      if (!lines.length) throw new Error("Seçili bölümde okunacak metin yok.");
      const keyWords = t.range ? words.filter((w) => w.end > t.range!.start && w.start < t.range!.end) : words;
      // A line is read by whoever says its first word.
      const per = speakerVoicesOf(a.speaker_voices, t, voice, voice.lang);
      const who = per.size ? labelWords(words, t.speakers) : words;
      const voiceAt = (i: number) => per.get(who[lines[i].first]?.speaker ?? -1)?.voice ?? voice;
      const start = t.range?.start ?? 0;
      const end = t.range?.end ?? t.duration;
      const started = Date.now();
      const { clips, overflow } = await placeLines(lines, t.duration, end, per.size ? voiceAt : voice, report, start);
      const meta: DubMeta = {
        voice,
        ...(per.size && { speakerVoices: [...per].map(([speaker, x]) => ({ speaker, name: x.name, voice: x.voice })) }),
        language: a.language,
        key: dubKey(keyWords),
        duration: t.duration,
        ...(t.range && { start }),
        end,
        lines,
        clips: clips.map((c) => ({ line: c.line, start: c.start, seconds: c.audio.length / 48000 })),
        overflow,
        elapsed: (Date.now() - started) / 1000,
      };
      saveDub(t.id, meta, clips);
      const spoken = meta.clips.reduce((n, c) => n + c.seconds, 0);
      const warn = overflow ? `\nUyarı: ${overflow.start.toFixed(1)}. saniyedeki son cümle sığmıyor, ${overflow.seconds.toFixed(1)} sn taşıyor; cümle kısaltılabilir.` : "";
      return `Seslendirildi: ${meta.clips.length}/${lines.length} satır, ${spoken.toFixed(1)} sn ses (${VOICE_INFO[voice.model].name}${voice.model === "supertonic" ? ` ${voice.style}` : ""}), ${meta.elapsed.toFixed(1)} sn sürdü.${per.size ? `\n${[...per].map(([, x]) => `${x.name}: ${voiceLabel(x.voice)}`).join(", ")}` : ""}${warn}${note}`;
    }),
);

server.registerTool(
  "export_dub",
  {
    title: "Seslendirmeyi WAV yaz",
    description: "dub ile yapılmış seslendirmeyi (orijinal ses karışmadan) 16 bit, 48 kHz, mono WAV dosyası olarak yazar.",
    inputSchema: { id: z.string(), output: z.string().describe("Yazılacak .wav dosyasının yolu") },
  },
  async (a) => {
    try {
      store.load(a.id);
      if (!loadDub(a.id) || !existsSync(dubWavPath(a.id))) throw new Error("Bu transkriptin seslendirmesi yok; önce dub çalıştırılmalı.");
      const out = abs(a.output);
      mkdirSync(dirname(out), { recursive: true });
      copyFileSync(dubWavPath(a.id), out);
      return text(`Yazıldı: ${out}`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "preview_voice",
  {
    title: "Sesi dinle",
    description: "Bir sesin kısa bir örneğini WAV dosyası olarak yazar; seslendirmeden önce ses, ton ve seed seçmek için. Metin verilmezse örnek bir cümle okunur.",
    inputSchema: {
      output: z.string().describe("Yazılacak .wav dosyasının yolu"),
      text: z.string().optional(),
      lang: z.enum(MT_CODES).default("tr"),
      ...VoiceShape,
      background: Background,
    },
  },
  (a, extra) =>
    heavy("preview_voice", extra as unknown as Extra, a.background, async (report) => {
      const { voice, note } = voiceOf(a, a.lang as VoiceLang);
      const sample = a.text?.trim() || SAMPLE[a.lang as VoiceLang];
      report(0, "ses yükleniyor");
      const audio = await speak(await speaker(voice.model), sample, voice);
      const out = abs(a.output);
      writeDubWav(out, [{ line: 0, start: 0, audio }], 0);
      return `Yazıldı: ${out} (${(audio.length / 48000).toFixed(1)} sn)${note}`;
    }),
);

server.registerTool(
  "speak_text",
  {
    title: "Metin seslendir",
    description:
      "Dosyasız, verilen metni yapay sesle okur ve zamanlı bir transkript açar (WAV onun medyası olur); render_captions ile seslendirmeli altyazılı video yapılır.",
    inputSchema: {
      text: z.string().min(1),
      lang: z.enum(MT_CODES).default("tr"),
      name: z.string().optional(),
      output: z.string().optional().describe("WAV'ı ayrıca buraya yaz"),
      ...VoiceShape,
      background: Background,
    },
  },
  (a, extra) =>
    heavy("speak_text", extra as unknown as Extra, a.background, async (report) => {
      const { voice, note } = voiceOf(a, a.lang as VoiceLang);
      const words = wordsFromText(a.text);
      if (!words.length) throw new Error("Okunacak metin yok.");
      const lines = dubLines(words, dubBySentence(a.lang, a.lang));
      // No media clock: lines follow one another.
      const { clips } = await placeLines(lines, 0, 0, voice, report);
      const timed = timeToDub(words, lines, clips.map((c) => ({ line: c.line, start: c.start, seconds: c.audio.length / 48000 })));
      const last = clips.at(-1);
      const duration = last ? last.start + last.audio.length / 48000 : 0;
      const t = store.create({ name: a.name ?? a.text.trim().slice(0, 40), duration, lang: a.lang as VoiceLang, words: timed, model: VOICE_INFO[voice.model].name });
      const wav = join(dirname(dubWavPath(t.id)), `${t.id}.speech.wav`);
      writeDubWav(wav, clips, duration);
      t.source = wav;
      store.save(t);
      if (a.output) {
        const out = abs(a.output);
        mkdirSync(dirname(out), { recursive: true });
        copyFileSync(wav, out);
      }
      return `${summary(t)}\n${duration.toFixed(1)} sn ses: ${wav}${a.output ? `\nAyrıca yazıldı: ${abs(a.output)}` : ""}${note}`;
    }),
);

server.registerTool(
  "job_status",
  {
    title: "İş durumu",
    description:
      "Arka planda başlatılan bir işin durumunu ve bittiyse sonucunu verir. job_id verilmezse bütün işleri listeler. " +
      "wait verilirse iş bitene kadar en fazla o kadar saniye (0–60) bekleyip sonucu döner.",
    inputSchema: {
      job_id: z.string().optional(),
      wait: z.number().min(0).max(60).optional().describe("İş bitene kadar en fazla bu kadar saniye bekle (0–60 sn)"),
    },
  },
  async (a) => {
    if (!a.job_id) {
      const all = jobs.list();
      return text(all.length ? all.map(jobs.describe).join("\n") : "Kayıtlı iş yok.");
    }
    const j = a.wait ? await jobs.waitFor(a.job_id, a.wait) : jobs.get(a.job_id);
    return j ? text(jobs.describe(j)) : fail(`"${a.job_id}" kimlikli iş yok (sunucu yeniden başlamış olabilir).`);
  },
);

server.registerTool(
  "cancel_job",
  {
    title: "İşi durdur",
    description: "Çalışan ya da sırada bekleyen bir arka plan işini (transcribe, dub, render_captions vb.) ve varsa Chrome / ffmpeg sürecini durdurur. job_id verilmezse o an çalışan (yoksa sıradaki son) işi durdurur.",
    inputSchema: { job_id: z.string().optional().describe("Durdurulacak işin kimliği (j1, j2...); verilmezse çalışan iş") },
  },
  async (a) => {
    try {
      const j = jobs.cancel(a.job_id);
      return text(jobs.describe(j));
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
