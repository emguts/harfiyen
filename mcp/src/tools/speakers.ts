// Speaker diarization & management tools: tell_speakers, rename_speaker, assign_speaker, merge_speakers, find_faces.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assign, merge, rename } from "../../../src/lib/speakers";
import { describeFaces, findFaces, keepFaces } from "../faces";
import { tellSpeakers } from "../pipeline";
import * as store from "../transcript";
import { Background, fail, heavy, preview, render, text, type Extra } from "./common";

export function registerSpeakerTools(server: McpServer) {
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
    "find_faces",
    {
      title: "Yüzleri bul",
      description:
        "Videodaki yüzleri bulur ve zaman içinde takip eder (uygulamadaki \"Yüzleri bul\" ile aynı model ve kod: YuNet, saniyede 5 bakış). Her yüzün ağzının ne kadar oynadığı da ölçülür; konuşmacılar ayrıldıysa (tell_speakers) hangi yüzün kimin olduğu buradan tahmin edilir. Sonuç transkriptte saklanır ve export_project ile projeye geçer. render_captions bunları kullanır: follow_speaker ile dar kadraj konuşanı takip eder, altyazı yüzlerden uzak durur. render_captions gerekirse yüzleri kendisi de bulur; bu araç önceden bakmak ya da yeniden bulmak içindir.",
      inputSchema: { id: z.string(), background: Background },
    },
    (a, extra) =>
      heavy("find_faces", extra as unknown as Extra, a.background, async (report) => {
        const t = store.load(a.id);
        const faces = await findFaces(t, report);
        keepFaces(t, faces);
        store.save(t);
        return describeFaces(t, faces);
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
}
