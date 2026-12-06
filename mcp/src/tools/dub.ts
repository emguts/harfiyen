// Dubbing & text-to-speech tools: dub, export_dub, preview_voice, speak_text.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { labelWords } from "../../../src/lib/speakers";
import { dubBySentence, dubKey, dubLines, dubWavPath, loadDub, placeLines, saveDub, speak, timeToDub, wordsFromText, writeDubWav, type DubMeta } from "../dub";
import { isMtLang, langName } from "../lang";
import * as store from "../transcript";
import type { Transcript } from "../transcript";
import { fitVoice, OWN_VOICE, speaker, VOICE_INFO, type SpeakContext, type Voice, type VoiceLang, type VoiceModel } from "../voices";
import { voiceReferences } from "../../../src/lib/voiceRefs";
import { abs, Background, effectiveLang, fail, heavy, Language, MT_CODES, summary, text, type Extra } from "./common";

const VoiceShape = {
  voice: z
    .enum(["ema", "mini", "ahenk", "supertonic", "chatterbox"])
    .default("ema")
    .describe("ahenk rakamları en iyi okur; supertonic çok dilli; chatterbox çok dilli, başka dile çeviride herkesi kendi sesiyle okur (866 MB, işlemcide ~2x gerçek zaman)"),
  style: z
    .enum(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5", "male", "female", "own"])
    .optional()
    .describe("Supertonic: M1–M5 erkek, F1–F5 kadın (varsayılan M3). Chatterbox: male, female ya da own (her konuşmacı kendi sesiyle; yalnız dosyanın dilinden başka dile seslendirmede); varsayılan izin varsa own, yoksa male"),
  pitch: z.number().min(-4).max(4).default(0).describe("Yarım ton; Supertonic ve Chatterbox'ta yok"),
  seed: z.number().int().min(0).default(0).describe("Farklı vurgu"),
};

const SpeakerVoices = z
  .array(
    z.object({
      speaker: z.string().describe("Ad ya da numara (1'den)"),
      voice: z.enum(["ema", "mini", "ahenk", "supertonic", "chatterbox"]).optional(),
      style: VoiceShape.style,
      pitch: z.number().min(-4).max(4).optional(),
      seed: z.number().int().min(0).optional(),
    }),
  )
  .optional()
  .describe("Konuşmacı başına ses (tell_speakers'tan sonra). Projede (uygulamada) konuşmacıya verilmiş ses temel alınır; eksik alanlar buradan ya da genel ses ayarından; sesi olmayan konuşmacı ana sesle okunur");

const CHATTERBOX_STYLE: Record<string, string> = { own: "kendi sesi", male: "erkek", female: "kadın" };
const voiceLabel = (v: Voice) =>
  `${VOICE_INFO[v.model].name}${v.model === "supertonic" ? ` ${v.style}` : v.model === "chatterbox" ? ` (${CHATTERBOX_STYLE[v.style] ?? v.style})` : ""}`;

/** Why a speaker's own voice cannot be used here; the rule is the app's (src/tts/voice.ts, OWN_VOICE). */
const OWN_SAME_LANG =
  "Kendi ses (style: own) yalnızca dosyanın dilinden başka bir dile seslendirmede kullanılır: aynı dilde birinin sesiyle söylemediği sözleri söyletmek olur. Önce translate, sonra language=translation; ya da Chatterbox'ın hazır sesi (male, female).";

/** Each listed speaker's voice, by the speaker's number: the base voice with what was given on top. */
function speakerVoicesOf(
  asked: z.infer<typeof SpeakerVoices>,
  t: Transcript,
  base: Voice,
  lang: VoiceLang,
): Map<number, { name: string; voice: Voice }> {
  const out = new Map<number, { name: string; voice: Voice }>();
  const names = t.speakers?.names;
  // The voices given in the app come first; what the tool was asked for goes over them.
  names?.forEach((name, i) => {
    const own = t.speakers?.voices?.[i];
    if (own) out.set(i, { name, voice: fitVoice({ ...own, lang } as Voice) });
  });
  if (!asked?.length) return out;
  if (!names?.length) throw new Error("Konuşmacı başına ses için önce tell_speakers ile konuşmacılar ayrılmalı.");
  for (const x of asked) {
    const wanted = x.speaker.trim();
    const byName = names.findIndex((n) => n.toLowerCase() === wanted.toLowerCase());
    const index = byName >= 0 ? byName : /^\d+$/.test(wanted) ? Number(wanted) - 1 : -1;
    if (index < 0 || index >= names.length) throw new Error(`"${x.speaker}" diye bir konuşmacı yok; olanlar: ${names.map((n, i) => `${i + 1}. ${n}`).join(", ")}.`);
    const given = {
      ...(x.voice && { model: x.voice }),
      ...(x.style && { style: x.style }),
      ...(x.pitch !== undefined && { pitch: x.pitch }),
      ...(x.seed !== undefined && { seed: x.seed }),
    };
    out.set(index, { name: names[index], voice: fitVoice({ ...(out.get(index)?.voice ?? base), ...given, lang }) });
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

/** `ownAllowed`: the dub is of a file, into another language than its own (OWN_VOICE). */
function voiceOf(a: { voice: VoiceModel; style?: string; pitch: number; seed: number }, lang: string, ownAllowed = false) {
  if (!isMtLang(lang)) throw new Error(`Seslendirme ${langName(lang)} için yok; okunabilen diller: tr, en, de, fr, es, ru.`);
  if (a.style === OWN_VOICE && !ownAllowed) throw new Error(OWN_SAME_LANG);
  const style = a.style ?? (a.voice === "chatterbox" ? (ownAllowed ? OWN_VOICE : "male") : "M3");
  const asked: Voice = { lang, model: a.voice, style, pitch: a.pitch, seed: a.seed };
  const voice = fitVoice(asked);
  const note = voice.model !== asked.model ? `\nNot: ${lang === "tr" ? "Bu sesi" : `${langName(lang)} dilini`} yalnızca Supertonic ve Chatterbox okur; ses Supertonic'e çevrildi.` : "";
  return { voice, note };
}

export function registerDubTools(server: McpServer) {
  server.registerTool(
    "dub",
    {
      title: "Seslendir",
      description:
        "Transkripti ya da çevirisini yapay sesle okur, her satırı kendi zamanına koyar (sığmayan 1,35 kata kadar, Supertonic 1,15, Chatterbox 1,3 hızlanır). Kaydedilir: render_captions videoya karıştırır, export_dub WAV verir. Başka dilde voice-over için önce translate, sonra language=translation (Türkçe dışı Supertonic ya da Chatterbox). Herkes kendi sesiyle konuşsun diye: tell_speakers, translate, sonra voice=chatterbox (style own varsayılan); her konuşmacının sesi dosyada tek başına konuştuğu en temiz yerden alınır. Kendi ses yalnızca başka dile çeviride olur. Chatterbox işlemcide gerçek zamanın ~2 katı sürer (uzun işte background).",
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
        const ownAllowed = tr && lang !== baseLang && !!t.source;
        const { voice, note } = voiceOf(a, lang, ownAllowed);
        const allLines = dubLines(words, dubBySentence(lang, baseLang));
        const lines = t.range ? allLines.filter((l) => l.end > t.range!.start && l.start < t.range!.end) : allLines;
        if (!lines.length) throw new Error("Seçili bölümde okunacak metin yok.");
        const keyWords = t.range ? words.filter((w) => w.end > t.range!.start && w.start < t.range!.end) : words;
        // A line is read by whoever says its first word.
        const per = speakerVoicesOf(a.speaker_voices, t, voice, voice.lang);
        // Own voices asked for here must be allowed; those set in the app read in a ready-made voice instead, as there.
        if (!ownAllowed) {
          if (a.speaker_voices?.some((x) => x.style === OWN_VOICE)) throw new Error(OWN_SAME_LANG);
          for (const x of per.values()) if (x.voice.style === OWN_VOICE) x.voice = { ...x.voice, style: "male" };
        }
        const who = t.speakers ? labelWords(words, t.speakers) : words;
        // Where speakers' own voices are taken from: the stretches of the file where each speaks alone.
        const own = ownAllowed && (voice.style === OWN_VOICE || [...per.values()].some((x) => x.voice.style === OWN_VOICE));
        const source = own ? { file: t.source!, refs: voiceReferences(t.words, t.speakers) } : null;
        const ctx = (i: number): SpeakContext => ({ who: who[lines[i].first]?.speaker, source });
        const voiceAt = (i: number) => per.get(who[lines[i].first]?.speaker ?? -1)?.voice ?? voice;
        const start = t.range?.start ?? 0;
        const end = t.range?.end ?? t.duration;
        const started = Date.now();
        const { clips, overflow } = await placeLines(lines, t.duration, end, per.size ? voiceAt : voice, report, start, ctx);
        const meta: DubMeta = {
          voice,
          ...(per.size && { speakerVoices: [...per].map(([spk, x]) => ({ speaker: spk, name: x.name, voice: x.voice })) }),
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
        return `Seslendirildi: ${meta.clips.length}/${lines.length} satır, ${spoken.toFixed(1)} sn ses (${voiceLabel(voice)}), ${meta.elapsed.toFixed(1)} sn sürdü.${per.size ? `\n${[...per].map(([, x]) => `${x.name}: ${voiceLabel(x.voice)}`).join(", ")}` : ""}${warn}${note}`;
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
}
