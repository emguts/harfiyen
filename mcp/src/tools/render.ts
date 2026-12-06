// Video rendering tool: render_captions (Chrome/WebGPU or ffmpeg/libass).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fontIdOf, lookOf, saveLookToApp } from "../appstyle";
import { detectCrop, probe, type MediaInfo } from "../audio";
import { DEFAULT_CAPTIONS, renderCaptions, type RenderOptions } from "../captions";
import { findChrome, missingChrome } from "../chrome";
import { renderChrome, type ChromeStyle } from "../chromeCaptions";
import { findFaces, keepFaces, savedFaces } from "../faces";
import { BUNDLED } from "../fonts";
import * as store from "../transcript";
import { abs, Background, effectiveLang, heavy, type Extra } from "./common";

/** photo_frame as the app keeps it: "off" (or nothing asked and none in the project) is no frame. */
const frameOf = (asked: string | undefined, project: string | undefined) =>
  ((asked ?? project) === "off" ? undefined : (asked ?? project)) as "tint" | "solid" | "blur" | undefined;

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

export function registerRenderTools(server: McpServer) {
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
        kinetic: z.enum(["dugum", "pano", "fizik", "kamera", "poster", "darbe", "maske", "tunel", "satir", "sohbet", "notlar", "arama", "calar", "bildirim", "sesli", "kart"]).optional().describe("Altyazı yerine tam ekran kinetik tipografi"),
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
        photo_frame_size: z.number().min(0.3).max(0.95).optional().describe("Çerçeveli fotoğrafın en fazla kaplayacağı kısa kenar payı (varsayılan dikeyde ~0,76)"),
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
        bottom_margin: z.number().min(0.02).max(0.45).optional().describe("Alt kenar boşluğu, kare yüksekliğinin payı (varsayılan dikeyde 0,16, yatayda 0,08; TikTok için ~0,26)"),
        text_background: z.enum(["box", "outline", "shadow", "glass"]).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Vurgu rengi"),
        speaker_names: z.boolean().optional().describe("Konuşan değişince adını yaz"),
        censor: z.enum(["stars", "blur", "bar", "hide", "off"]).optional().describe("bleep_words kelimeleri altyazıda (varsayılan stars)"),
        aspect: z.enum(["9:16", "4:5", "1:1", "16:9"]).optional().describe("Verilirse projenin kırpma kutusu yok sayılır"),
        auto_crop: z.boolean().default(false).describe("Siyah kenarları otomatik kırp"),
        crop_position: z.enum(["orta", "sol", "sag", "ust", "alt"]).optional(),
        fit: z.enum(["fill", "fit"]).optional().describe("fill: kapla ve kes; fit: tamamı görünsün"),
        follow_speaker: z.boolean().optional().describe("Kadraj konuşanı takip etsin (uygulamadaki \"Kadraj konuşanı takip etsin\"): aspect ile dar bir kadraj (ör. 9:16) ve fill gerekir. Konuşmacılar ayrıldıysa (tell_speakers) konuşmacının yüzüne, değilse ağzı en çok oynayan yüze gider. Yüzler bulunmadıysa önce bulunur. Yalnızca Chrome yolunda. Verilmezse projenin ayarı"),
        avoid_faces: z.boolean().optional().describe("Altyazı yüzlerin üstüne düşmesin (uygulamadaki \"Yüzlerden uzak tut\"): yüzler bulunduysa varsayılan açık; true verilirse ve yüzler yoksa önce bulunur; false kapatır. Yalnızca Chrome yolunda"),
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
        const fromProject = ownStyle ? look.captions : { ...look.captions, size: undefined, sizeBasis: undefined, position: undefined, bottomMargin: undefined, background: undefined };
        const size =
          a.size !== undefined
            ? { size: a.size }
            : fromProject.size !== undefined
              ? { size: fromProject.size, sizeBasis: fromProject.sizeBasis }
              : { size: DEFAULT_CAPTIONS.size };
        // A ratio or position asked for here replaces the project's crop; a fit asked for drops the crop box (a box is a fill).
        const ownCrop = a.aspect === undefined && a.crop_position === undefined;
        const fit = a.fit ?? (ownCrop ? look.fit : undefined) ?? "fill";
        const follow = fit === "fill" ? (a.follow_speaker ?? (ownCrop ? look.follow : undefined)) : undefined;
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
            bottomMargin: a.bottom_margin ?? fromProject.bottomMargin,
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
          faces: look.faces ?? savedFaces(t),
          follow,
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
        let probedInfo: MediaInfo | null = null;
        if (a.auto_crop && t.source && a.picture !== "aura" && !a.photo_file && !a.cover_file) {
          probedInfo = await probe(t.source).catch(() => null);
          if (probedInfo?.hasVideo) {
            const detected = await detectCrop(t.source, probedInfo.duration, probedInfo.width, probedInfo.height);
            if (detected) {
              opts.cropBox = detected;
              opts.fit = "fill";
              early.push(`Siyah kenarlar otomatik kırpıldı (${Math.round(detected.w * probedInfo.width)}x${Math.round(detected.h * probedInfo.height)}).`);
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
          a.photo_frame_size,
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
        // The faces, found here when a following crop or captions kept off them are asked for and there are none yet.
        if (!chrome && (a.follow_speaker || a.avoid_faces)) {
          early.push("Konuşanı takip eden kadraj ve yüzlerden uzak altyazı yalnızca Chrome yolunda var; ffmpeg yolunda kadraj sabit kaldı.");
        } else if (chrome && !opts.faces && (follow || a.avoid_faces) && t.source) {
          if (follow && !opts.aspect) early.push("follow_speaker için dar bir kadraj gerekir (aspect, ör. 9:16).");
          if ((follow && opts.aspect) || a.avoid_faces) {
            const faces = await findFaces(t, (p, m) => report(p * 0.3, m));
            keepFaces(t, faces);
            store.save(t);
            opts.faces = faces;
            early.push(faces.tracks.length ? `Yüzler bulundu: ${faces.tracks.length} yüz.` : "Görüntüde yüz bulunamadı; kadraj sabit kaldı.");
          }
        }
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
        if (!a.photo_file && (a.photo_frame !== undefined || a.photo_frame_color !== undefined || a.photo_frame_size !== undefined)) {
          early.push("photo_frame, photo_frame_color ve photo_frame_size için photo_file da verilmeli.");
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
          ...(a.bottom_margin !== undefined && { bottomMargin: a.bottom_margin }),
          ...(a.color && { textColor: a.color }),
          ...(a.accent && { accentColor: a.accent }),
          ...(a.weight !== undefined && { weight: a.weight }),
          ...(a.italic !== undefined && { italic: a.italic }),
          ...(a.tracking !== undefined && { tracking: a.tracking }),
          ...(a.uppercase !== undefined && { uppercase: a.uppercase }),
          ...(a.text_background && { background: a.text_background }),
          ...(a.speaker_names !== undefined && { speakerNames: a.speaker_names }),
          ...(a.censor !== undefined && { censor: a.censor }),
          ...(a.avoid_faces !== undefined && { avoidFaces: a.avoid_faces }),
          ...(a.aura && { aura: a.aura }),
          ...(a.aura_style && { auraStyle: a.aura_style }),
        };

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
            photo: a.photo_file
              ? {
                  file: abs(a.photo_file),
                  blur: a.photo_blur ?? look.photoBlur,
                  frame: frameOf(a.photo_frame, look.photoFrame),
                  frameColor: a.photo_frame_color ?? look.photoFrameColor,
                  frameSize: a.photo_frame_size ?? look.photoFrameSize,
                }
              : undefined,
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

        // Persist visual settings to transcript only after render succeeds, with an undo checkpoint.
        if (a.save_to_project && a.preview_at === undefined) {
          const mediaInfo = probedInfo ?? (t.source ? await probe(t.source).catch(() => null) : null);
          store.checkpoint(t, "render_captions");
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
            photo: a.photo_file ? { blur: a.photo_blur ?? look.photoBlur, frame: frameOf(a.photo_frame, look.photoFrame), frameColor: a.photo_frame_color ?? look.photoFrameColor, frameSize: a.photo_frame_size ?? look.photoFrameSize } : undefined,
            aspect: opts.aspect,
            fit: a.fit,
            backdrop: a.backdrop,
            cropPosition: a.crop_position,
            follow: a.follow_speaker,
            mediaSize: mediaInfo && mediaInfo.hasVideo ? { width: mediaInfo.width, height: mediaInfo.height } : undefined,
            jumpCut: a.jump_cut,
            jumpCutOpts: jumpCut,
          });
          store.save(t);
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
}
